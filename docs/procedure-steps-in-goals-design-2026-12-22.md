# Procedure 的审批步与操作步进目标（GO19 默认方案，2026-12-22）

> 带日期的方案，不是现状。GO19 原排在「收敛与真实信号」阶段之后（`global-roadmap-2026-10-16.md` §7）；2026-12-23 起提前开工（维护者「不要因为 RS1 阻塞整个平台推进」，可撤回），
> 按第 18 节的顺序逐个 PR 做，第一个是 GO19-0（契约与读，不带行为）。分叉已定，见第 20 节。
> 第 2 节是对照 `main` 提交 `59320b7` 读代码核实过的现状（作者没有起数据库跑，每条写了依据；内核席位 2026-12-22 评审时逐条核过，并在临时库上跑了几处，见第 23 节）；第 3 节起写的东西在对应 PR 合入之前都不存在。
> 上位文档：`goal-orchestration-and-admin-agent-plan-2026-10-16.md`（下称「S11 方案」）§3、§4，`ai-native-architecture-review-2026-12-03.md` §5.4，
> 设计文档 `graph-ai-middle-platform-design.md` §5.9、§5.10。它们定了的不重开；本文新增的概念、不变量、状态都是**提议**。
> 文中「已核实」指读过上述提交的代码或迁移，「推断」指由已核实的事实推出但没有跑过，「建议」是本文提出的做法。
> 第 20 节的分叉协调线程已于 2026-12-22 按推荐项定下（可撤回，评审推翻了哪条的依据就改哪条）；第 19 节是本文自己定下、可以撤回的默认值；第 21 节单独回答 ActionType 与 Operation 两套治理字段的问题。

## 1. 结论

1. **缺口是真的，而且比「生成不了计划」大一层。** Procedure 有四种步骤，目标的计划只有一种（起一个 Worker）。带操作步或审批步的流程今天只能由入口智能体
   在对话里照着做，编排状态留在对话里；想让一次确定的调用进目标，只能包一个 Worker，为一次不需要判断的调用起一个模型容器。
2. **计划步骤从一种变成三种**：`worker`（现有）、`operation`（操作步）、`approval`（审批步），和 Procedure 的步骤种类用同一组词。`verify` 仍然不是步骤，它是验收检查。
   StepRun 的转移表不加边，只加一个等待原因（`step_approval`）和一个失败分类（`not_approved`）。
3. **操作步**：推进器在把这一步从 `ready` 推到 `running` 的同一个事务里，以请求人为 `on_behalf_of`、按请求人此刻的授权，调用与 Worker 的 `request_action`
   **同一个**受治理函数建一条 ActionRequest。之后的策略、审批、排队、执行、撤回、结果不明的核对全部是现有路径，推进器只按请求行的两列分流（现有的 `disposition.ts`）。
   不起 Task、不起容器、不调模型。平台没有自己的主体、授权或审批能力，所以「推进器不持业务权限」不是约定，是它手里没有任何可用的权限。
4. **审批步**：一个新的小实体 StepApproval（步骤审批），表示「流程走到这里，要某个人点头才往下走」。它**不是**动作审批（ActionRequest 的 Approval）：
   不批准任何动作，不改变任何策略结论，只决定依赖它的步骤能不能开始。只经人工通道、由人决定，决定时现算授权。
5. **审批步是流程检查点，不是强制控制。** 请求人可以不用这个流程，也可以修订计划拿掉它（留痕，算大修订）。要「这个动作必须有第二个人批」的，用策略
   （Operation 的 `require_approval` 与 `requester_can_approve = false`），那是每条路径都绕不开的地方（第 20 节 F1）。
   反过来也成立：**删掉或绕过审批步，不会让任何本来要审批的操作免批**，因为操作要不要审批从来不看审批步。
6. **确认计划不等于批准其中的动作**；通过审批步也不等于。三条底线里「触及有凭证、内部或有状态系统的动作必经审批」的落点仍然只有策略引擎和动作审批一处（I-G14）。
   代价是请求人确认计划后，要审批的操作步执行时还会再被问一次；这是有意的（F3）。
7. **I-G9 不需要新机制**：撤回按 `action_requests.step_run_id` 做，推进器建的请求同样带它；入口检查由「只有推进器在持锁的推进事务里能建」取代；
   数据库对已撤回行的守卫不变。审批步的未决请求在同一事务里一并撤回。
8. **ActionType 与 Operation**：建议把 ActionType 上的治理字段正式定为声明性的，加一条守卫不许策略、审批、执行路径读它；不做「发布时核对一致」，
   因为两者之间今天没有映射关系可核对，也没有任何本体声明过 ActionType（第 21 节）。GO19 不依赖 ActionType。
9. **第一版明确不做**：观察类 Operation 作为步骤、操作步的结果给下游绑定、自动补偿、多级或会签审批、按组织角色找审批人、异步操作契约、n8n、
   「必须走某个流程」的强制（第 3 节）。

## 2. 现状（`main` `59320b7`）

| # | 事实 | 依据 | 标注 |
|---|------|------|------|
| 1 | Procedure 步骤四种：`operation`（`gatekeeperId` + `operationName` + 可选说明）、`worker`、`approval`（只有 `description`）、`verify`。只有 `worker` 步带计划字段（`key`、`dependsOn`、`input`、`bindings`、`outputSchema`、`maxAttempts`） | `packages/shared/src/procedure.ts` | 已核实 |
| 2 | `fromProcedure` 遇到 `operation` 或 `approval` 步就不出计划（发布时仍允许，供照着做）；`verify` 步变成验收检查 | `application/goal/from-procedure.ts` `buildPlan` | 已核实 |
| 3 | 计划步骤 `PlanStepSchema` 是 strict 的，`worker` 必填，没有种类字段 | `packages/shared/src/goal-plan.ts` | 已核实 |
| 4 | StepRun：`pending → ready → running ⇄ waiting → succeeded \| failed`，`failed → ready`；等待原因 `approval`、`reconcile`、`external`、`acceptance`、`acceptance_unavailable`；`running` / `waiting` 也能回到 `ready`（续跑，goal/0025）；失败分类六种。`external` 在 `application/goal` 里没有写入点。状态守卫逐次更新地核转移：`ready → waiting` 一次更新会被拒，等待原因只能在进入 `waiting` 时定 | `packages/shared/src/transitions.ts`、`enums.ts`；内核席位在临时库上跑过守卫 | 已核实 |
| 5 | 推进器一次推进在一个事务里，先锁 GoalRun 再锁 StepRun，不调模型、不持凭证；尝试的 Task 在事务里建、提交后起 | `application/goal/advance.ts` 模块注释 | 已核实 |
| 6 | `request_action` 的执行类分支：重算请求人角色与可执行的门（R-35、R-37），读平台禁用表、MCP 信任、`autoApproveLow`，取已发布定义的摘要与目标实例，然后 `requestAction` 建行并过策略引擎。这段逻辑写在能力处理函数里，和调用方上下文（Handle、会话）交织 | `application/gateway/request-action-handler.ts` `requestActionHandler`、`runGovernedRequest` | 已核实 |
| 7 | `requestAction` 本身在 `governance/approval`，不依赖调用方是谁；传了 `stepRunId` 就用步骤的业务动作身份（步骤、门、Operation、参数摘要）做幂等键，结果不明且未核对的同类请求让新调用 409 | `governance/approval/request-action.ts` | 已核实 |
| 8 | ActionRequest 带 `step_run_id`（不可变）、`parent_worker_run_id`、`on_behalf_of`、`actor_runtime`。`actor_runtime` 是无约束的文本，今天只写 `human` 与 `pi` | `migrations/governance/0003`、`0022`；`request-action-handler.ts` | 已核实 |
| 9 | I-G9 三样：`request_action` 入口对 StepRun 加共享锁并只认 `running` / `waiting`；取消或修订在同一事务里按 `step_run_id` 撤回未开始的请求；数据库不许已撤回的行再动。执行侧不读 StepRun | `application/task/goal-step.ts` `lockGoalStepForNewWork`；`governance/approval/step-actions.ts`；`application/goal/control.ts`、`revise.ts`、`cancelling.ts` | 已核实 |
| 10 | 推进器按尝试判步骤时，用 `parent_worker_run_id` 圈出「这次尝试的请求」 | `step-actions.ts` `listStepActionOutcomes` 的 `raisedBy` | 已核实 |
| 11 | 动作审批：批准人须持有该门的范围（所有者视为持有一切），角色过 `approve` 的 `minRole`；行上 `requester_can_approve = false` 时请求人不能自批，所有者也不例外；`high`、未发布或非 `auto_approvable` 的必须由人（`human` 主体）决定。`requester_can_approve` 默认：`high` 为 false，其余为 true，工作区可覆盖 | `governance/approval/decide.ts`、`reads.ts`、`routing.ts`；`governance/policy/engine.ts` | 已核实 |
| 12 | 待审批 24 小时过期（`DEFAULT_APPROVAL_TIMEOUT_MS`，5 分钟扫一次） | `governance/approval/execution.ts`；`packages/kernel/src/index.ts` | 已核实 |
| 13 | 平台代请求人做观察已有先例：验收检查与核对检查用请求人的观察权限、套上请求人的智能体排除项，在事务外调门，结果记成 Observation | `application/goal/platform-observation.ts` | 已核实 |
| 14 | 目标只有请求人和工作区所有者（人工通道）读得到 | `application/goal/views.ts` `goalVisibleTo` | 已核实 |
| 15 | 步骤预算 `usage.steps` 数的是带 `step_attempt` 的 Task | `application/task/goal-step.ts` `readGoalRunsUsage` 注释 | 已核实 |
| 16 | 「已汇报」的结束方式要求：定时任务发起、`read_only`、计划没有验收检查、从没验证过。只读运行的步骤 Handle 不带执行类能力与门 | `application/goal/reported.ts`；`application/task/step-attempt.ts` | 已核实 |
| 17 | 规划器的 Handle 是封闭四项，含 `list_allowed_operations`；修订里新增或改动的步骤能执行动作就算大修订（`execution_step`） | `application/task/planning-task.ts`；`application/goal/revision-class.ts` | 已核实 |
| 18 | Operation 有版本号（每次修订加一）与定义摘要 `operationRecordDigest`；ActionRequest 记下发起时的摘要，门只在仍运行那个定义时才执行；「始终允许」的规则绑定勾选时的定义摘要（遗留 218） | `governance/gatekeepers/manifest.ts`；`request-action-handler.ts`；`governance/policy/engine.ts` | 已核实 |
| 19 | 内核里没有按 `params_schema` 校验 `request_action` 参数的代码，参数由门在执行时校验 | 检索 `request-action-handler.ts`、`action-executor.ts`、`request-action.ts`；内核席位复核 | 已核实 |
| 20 | 已执行的动作没有自动补偿：转移表有 `failed → compensated`，`compensateActionRequest` 没有调用方 | `transitions.ts`；内核席位复核（只有测试在调） | 已核实 |
| 21 | 控制台对带操作步或审批步的流程写的是「照着做，不能生成目标，不能定时」 | `packages/web/src/lib/procedure-template.ts`、`trigger-form.ts` | 已核实 |
| 22 | 不变量编号 I-G1–I-G9 已用，I-G10 起没有人用 | 检索 `docs`、`packages` | 已核实 |

## 3. 范围

**做**（两个可以分开交付的半边，b 不依赖 a）：

- **GO19a 审批步**：计划步骤种类 `approval`、StepApproval、决定能力、通知、控制台。
- **GO19b 操作步**：计划步骤种类 `operation`、推进器发起 ActionRequest、定义钉住、Procedure 模板字段、控制台。
- 两者共用的：计划 schema 的步骤种类、`fromProcedure` 放开、修订分类、计划提示、入口与规划器提示词的一节。

**第一版不做**，各带再看的条件：

| 不做 | 为什么 | 再看的条件 |
|------|--------|-----------|
| 观察类 Operation 作为步骤 | 观察不经 ActionRequest，要另一条路径（行、认领、重试），是第三个「平台观察的属主」；路线图写的是「发起 ActionRequest」 | 出现一条流程，读到的值要不经模型传给下一步（F5） |
| 操作步的结果给下游步骤绑定 | 门的返回是外部内容，进下游输入前要定脱敏与大小规则 | 同上，或接静态 workflow（F6） |
| 自动补偿、步骤级 `onFailure` | S11 方案 §4.8 已定「补偿是一个新计划步骤，按普通执行动作审批」；GO19b 让这一步变便宜，不改这个决定 | 真实旅程里出现第 3 次同样的手工补偿 |
| 让计划作者点名把上游步骤输出的字段给非请求人的审批人看 | 这些字段要离开目标的可见范围，先要定脱敏规则 | 真实旅程里出现审批人因为看不到而盲批或一律拒绝 |
| 等人的时间不计入墙钟预算 | 要改 I-G6 的计法；第一版用计划检查的提示兜住（9.1） | RS4 的人工门度量显示目标常因等人而耗尽用时 |
| 多级审批、会签、按组织角色或汇报线找审批人 | 平台没有组、岗位、汇报线这些概念，现有授权关系只有三种（第 8.3 节） | 企业身份（DG6）之后 |
| 「这个动作只能经某个流程执行」的强制 | 需要一个新的治理概念（受控流程），不是给步骤加锁能做到的（F1） | 第一个外部企业部署提出 |
| 异步操作契约、n8n | 路线图 §7 已挂触发条件，GO19b 是它们的前置，不是它们本身 | 见路线图 |
| 把确认计划当作对其中动作的预批准 | 等于新增一条批准路径，碰 I-T3、I-T4 与底线二（F3） | 委托边界（E5）的设计 |
| 入口或规划器代人决定审批步 | 人工通道的决定不经 Handle（设计 §5.3 第 9 条） | 不做 |

## 4. 概念与用词

### 4.1 存在什么

| 概念 | 属于 | 一等还是属性 | 含义 |
|------|------|-------------|------|
| **步骤种类**（`kind`） | Governance | 计划条目与 StepRun 的属性 | `worker` / `operation` / `approval`。条目不写时是 `worker`，所以已存的计划不用改。随条目不可变：换种类就是换条目，按现有规则取代旧 StepRun |
| **操作步** | Governance | 计划条目的一种 | 一次确定的调用：一个门上一个已发布的执行类 Operation、固定参数、可选的参数绑定。没有 Worker、没有输出、没有文件 |
| **审批步** | Governance | 计划条目的一种 | 一个检查点：问什么（`prompt`）、谁能决定（`approver`）、等多久（`timeoutSeconds`） |
| **StepApproval（步骤审批）** | Governance | **一等，新增** | 审批步的一次尝试向人提出的请求，以及人给出的决定。状态见 7.4 |
| **平台发起的 ActionRequest** | Governance | 现有实体的一种来源 | `actor_runtime = 'platform'`：操作步的一次尝试建的请求。它不是新的主体种类，`on_behalf_of` 是请求人 |
| **钉住的定义** | Governance | 操作步条目的属性 | 计划被提出时那个 Operation 已发布定义的摘要（第 11 节） |

不新增：Workflow 实体、引擎、新的主体种类、新的 Grant 种类、新的策略结论。

### 4.2 容易混的词

| 词 | 指什么 | 不是什么 |
|----|--------|---------|
| 动作审批（Approval） | 对一条 ActionRequest 的批准或拒绝，按门的范围路由（I14） | 不是审批步 |
| 步骤审批（StepApproval） | 对「计划能不能往下走」的决定。文档与代码里叫审批步（计划条目）与步骤审批（实体）；**控制台对用户叫「检查点」**，「批准」这个词只留给动作（UX 席位 2026-12-22，第 14 节） | 不批准任何动作；不是验收 |
| 步骤试用批准 | 一步要用未发布的 Skill 草稿时，人批准的一次试用（GO8b） | 与上两者无关 |
| 本人确认（`requester_confirm`） | 验收检查的一种，回答「做成了没有」（I-G5） | 不是流程里的检查点 |
| 等待原因 `approval` | 步骤名下有请求还没决定或还没执行完（现有） | 不是在等审批步 |
| 等待原因 `step_approval`（新） | 审批步在等人决定 | — |
| 暂停原因 `needs_decision` | 目标级的例外：平台不知道怎么往下走，等请求人 | 审批步在等人时目标**不**暂停，别的分支照常推进 |

审批步不复用目标的 `paused(needs_decision)`，原因三条：暂停是例外路径，计划内的检查点不是例外；暂停会停掉并行的分支；规划器会给 `needs_decision` 的暂停开规划轮，
不应该为一个按计划等人的步骤去想办法绕路。

## 5. 关系

- `PlanRevision` 的操作步 `targets Operation`（门实例 + 名字，钉住定义摘要）。
- `ActionRequest raised_in StepRun`（现有关系）；操作步的请求**直接**由步骤的一次尝试发起，不经 Task：`ActionRequest raised_by_attempt (StepRun, attempt)`（1:0..1，每次尝试至多一条）。
- `StepApproval of StepRun`（N:1，每次尝试一条）；`StepApproval decided_by Principal`（人，0..1）；`StepApproval recorded_as Decision`（0..1，决定时写）。
- `StepRun depends_on StepRun`（现有）是审批步起作用的唯一方式：依赖审批步的步骤在它 `succeeded` 之前不会 `ready`。审批步不指向任何 ActionRequest。
- `Procedure` 的操作步 `pins Operation@digest`（发布时由内核记下）。

**永不允许**（增量）：

1. 平台发起的 ActionRequest 没有 `step_run_id`，或带 `parent_worker_run_id`；推进器之外的任何路径写出 `actor_runtime = 'platform'` 的行。
2. 非 `worker` 种类的 StepRun 名下有 Task。
3. StepApproval 的决定经 Handle 通道写入，或由非 `human` 主体写入；平台（推进器、规划器、入口）替人决定；超时被记成通过或被跳过。
4. 步骤审批的通过、或计划的确认，使任何 ActionRequest 的策略结论变化或状态前进。
5. 被取消目标或被修订移除步骤的 StepApproval 仍被决定并推进步骤。
6. 步骤审批的决定被记成验收依据。
7. 只读运行（`goal_runs.read_only`）的计划里有操作步。

## 6. 不变量

接着 I-G1–I-G9 编（前缀登记在设计文档 §5.9，合入时在那张表里补上 I-G10–I-G16）。

| # | 不变量 | 机制（建议） |
|---|-------|-------------|
| I-G10 | 操作步与审批步不起 Task、不起容器、不调模型 | `step_runs.kind` 落库且不可变；`tasks` 上的触发器拒绝给非 `worker` 步建 Task；推进器对这两种步骤不走 `createStepAttemptTask`；依赖守卫：`application/goal` 不依赖模型客户端（现有分层若未覆盖则补一条 dependency-cruiser 规则） |
| I-G11 | 操作步的外部动作只有一条路：推进器在把这一步推到 `running` 的同一事务里，以请求人为 `on_behalf_of`、按请求人此刻的授权现算范围，经与 `request_action` 相同的受治理函数建 ActionRequest。平台没有自己的主体、Grant、Handle、审批能力 | 9.2 的共用函数；`action_requests` 的 CHECK：`actor_runtime = 'platform'` 当且仅当 `step_run_id`、`step_attempt` 非空且 `parent_worker_run_id` 为空；`actor_runtime` 加取值约束；触发器：平台来源的行，`on_behalf_of` 就是那个目标的请求人，且那一步的种类是 `operation`；**调用方**先拿请求人的授权锁（推进器在推进事务的第一句，9.2 第 0 步；`request_action` 照旧由处理函数先拿）；共用函数自己不拿（它在推进器里跑在行锁之后，自己拿会把次序反过来），只核对本事务已经持有这把锁，没有就抛错；范围由共用函数自己算 |
| I-G12 | 操作步每次尝试至多一条 ActionRequest；同一业务动作身份至多执行一次（I-G4 原样适用） | 唯一索引 `(workspace_id, step_run_id, step_attempt)`（只对平台发起的行）；身份键沿用 `stepIdempotencyKey` |
| I-G13 | 操作步执行的是计划被提出时人看到的那个 Operation 定义：开始时已发布定义的摘要与钉住的不同，就不建请求、不占尝试，目标暂停等人 | 计划条目里的摘要由内核写、调用方给的值必须等于当前已发布的；建请求时由共用函数拿期望的摘要与它读到并写进请求的**同一行**比（9.2 第 3 步），没有先比后读的窗口；ActionRequest 自己的 `operation_digest` 与门侧核对照旧 |
| I-G14 | 确认计划、通过步骤审批，都不批准任何动作：ActionRequest 的策略结论只来自策略引擎，批准只来自动作审批 | StepApproval 与 `action_requests` 之间没有写路径；`requestAction` 的输入里没有「已预批」这样的字段；守卫测试：带审批步在前的 `high` 操作步照样进 `pending_approval`，且请求人不能自批；同一个计划删掉审批步或改掉对它的依赖后，那个操作步的策略结论与可批准的人逐项相同 |
| I-G15 | 步骤审批只由人经人工通道决定，授权在决定时现算；`requesterMayDecide` 为假时请求人不能决定，他是工作区所有者也一样；超时是「没有通过」；他决定的就是他看到的那一张 | 能力只登记在人工通道；决定函数核对主体种类、角色、门的范围、是否请求人；`decide_step_approval` 收卡片的内容摘要，与决定那一刻现算的不同就 409、什么也不决定（8.4）；数据库守卫：`approved` 行必有 `decided_by` 与 `decision_id`，`expired` 行没有 |
| I-G16 | 步骤审批不是验收依据，I-G5 的依据表不变 | 验收轮不读 `step_approvals`；I-G5 检查器的输入不含它 |

I-G9 与 I-G2 对新步骤的读法（不另编号，随 GO19 的 PR 写进这两条的机制栏）：

- **I-G9**：操作步的请求只在推进事务里建，那个事务持有 GoalRun 与 StepRun 的行锁，并且先确认这一步在当前计划里、目标是 `running`，所以「非当前或已取消的步骤发起动作」
  在构造上不可能，不需要 `lockGoalStepForNewWork` 那样的入口检查。撤回按 `step_run_id`，已覆盖。未决的 StepApproval 在取消或取代步骤的同一事务里改为 `withdrawn`。
- **I-G2**：对已不在当前计划里的审批步做决定，409，不改任何状态；晚到的请求结果照常入库入审计，不推进。
- **I-G1**（一步的每次尝试至多一个 Task）：只对 `worker` 步说「尝试对应 Task」。操作步的一次尝试对应 StepRun 上记下的那一条请求（新建的或回放的），审批步的一次尝试对应一条 StepApproval，都没有 Task（I-G10）。
  巡检现有的 I-G1 `attempts` 与 I-G9 `step-mismatch` 两条判断要按步骤种类和请求来源分开写，否则会把正常的操作步、审批步报成违规（第 16 节）。

## 7. 状态与生命周期

### 7.1 计划条目（`packages/shared/src/goal-plan.ts`，建议的形状）

```
PlanStep = WorkerStep | OperationStep | ApprovalStep          按 kind 区分，缺省为 worker

OperationStep  { key, kind: 'operation',
                 operation: { gatekeeperId, name, digest },    digest 由内核写
                 params?, bindings?,                           bindings 的 to 指向 params 里的字段
                 dependsOn?, maxAttempts?,
                 reconcile?: { check },                        动作就是这一步自己，只声明怎么核对
                 acceptance? }                                 步骤级验收，三种平台检查

ApprovalStep   { key, kind: 'approval',
                 prompt,                                       问什么，不许带疑似凭据
                 approver: { kind: 'requester' }
                         | { kind: 'gate', gatekeeperId, requesterMayDecide? },
                 timeoutSeconds?, dependsOn? }
```

操作步与审批步没有 `outputSchema`，别的步骤不能从它们绑定、不能读它们的文件，评审检查的 `subjects` 不能点它们（计划检查拒绝）。
`worker` 步的 schema 不变。三种都保持 strict。

### 7.2 操作步的 StepRun（转移表不加边）

```
pending ──unblock（依赖都成功）──▶ ready
ready ──start──▶ running ──wait──▶ waiting(approval)                         同一事务两次转移；请求在等决定、在排队或在执行
ready ──start──▶ running ──fail──▶ failed(action_refused)                    同一事务两次转移；建出来就是 denied
waiting(approval) ──resume──▶ running ──wait──▶ waiting(acceptance) ──▶ succeeded | failed(verification_failed)
                                                                             请求 executed / verified，且声明了步骤验收
waiting(approval) ──succeed──▶ succeeded                                     请求 executed / verified，没有步骤验收
waiting(approval) ──resume──▶ running ──wait──▶ waiting(reconcile) ──▶ 见 9.6  请求 failed + outcome_unknown
waiting(approval) ──fail──▶ failed(transient) ──retry（退避，次数未满）──▶ ready
                                                                             请求 failed + not_delivered
waiting(approval) ──fail──▶ failed(action_refused)                           请求 rejected / expired / denied / failed + refused
未结束 ──修订移除──▶ superseded；──目标取消──▶ cancelled（同一事务撤回未开始的请求）
```

一行里连着的两次转移在**同一个事务里分两次更新**：状态守卫逐次核转移，`ready → waiting` 一次更新会被拒，等待原因也只能在进入 `waiting` 时定，所以换等待原因要先回 `running`（内核席位在临时库上跑过）。
事务外看不到中间的 `running`，代价是多一条审计和一个 `StepRunUpdated`。`waiting` 可以直接到 `succeeded` 或 `failed`，今天的 Worker 步就是这样结算的，只有开始和换等待原因才要两次。
右边每一种分流都是 `disposition.ts` 已有的表，读的是这次尝试那一条请求：StepRun 上记下的请求 id（9.2 第 4 步；库里约束它必须属于这一个 StepRun），不按 `parent_worker_run_id`，也不按 `step_attempt` 去找（回放的行带旧尝试号，9.3）。

### 7.3 审批步的 StepRun

```
pending ──unblock──▶ ready
ready ──start──▶ running ──wait──▶ waiting(step_approval)                    同一事务两次转移：建 StepApproval(pending)，通知有权决定的人
waiting(step_approval) ──succeed──▶ succeeded                                approved；由决定函数与 StepApproval 的终结同一事务写
waiting(step_approval) ──fail──▶ failed(not_approved)                        rejected：决定函数同一事务写；expired：推进器同一事务写（9.4）
failed(not_approved) ──请求人恢复目标时点名重问──▶ ready                      推进器自己从不重问
未结束 ──修订移除──▶ superseded；──目标取消──▶ cancelled（同一事务把 StepApproval 改为 withdrawn）
```

没有人有权决定时（第 8.3 节）不建请求、不占尝试，目标 `paused(needs_decision)` 并写明原因，和准入被拒的步骤一样。

### 7.4 StepApproval

```
pending ──approve（人，人工通道）──▶ approved
pending ──reject（人，人工通道，必须写理由）──▶ rejected
pending ──到期（推进器）──▶ expired
pending ──步骤被取消或取代（同一事务）──▶ withdrawn
```

四个都是终态。进 `packages/shared/src/transitions.ts`（`STEP_APPROVAL_TRANSITIONS`）并有穷举测试与数据库守卫，不走「只有枚举值、转移靠模块代码」那条老路
（`dev-loop/an1-3` 清单第 6 条说的就是这种欠账）。

### 7.5 ActionRequest

状态机不变。新增的只有来源：`actor_runtime = 'platform'` 与 `step_attempt`。`await_decision` 照抄 Operation 的声明，但没有调用方在等，所以不影响任何行为。

## 8. 授权

### 8.1 操作步：平台代请求人，手里没有自己的权限

| 问题 | 回答 |
|------|------|
| 谁是 actor | 推进器，记为 `actor_runtime = 'platform'`。它不是主体，没有 Principal 行 |
| 以谁的名义 | 请求人（`on_behalf_of`），和这一步若由 Worker 来做时一样 |
| 授权是什么 | 请求人**此刻**的授权 ∩ 计划里确认过的那个 Operation。此刻的授权 = 入口范围现算后，再按 R-37 收窄到他现在能执行的门（`readExecuteAccess`）；他的智能体排除项与 `autoApproveLow` 设置同样适用，因为平台是在代他的智能体做事（与 `platform-observation.ts` 同一立场） |
| 授权缩小了怎么办 | 开始前发现请求人被停用、角色不够、或对这个门不再能执行：不建请求、不占尝试，`paused(authority_lost)`（I-G7 原样） |
| 策略 | 原样：I8 双信号、MCP 信任、参数带疑似凭据就必须人看、「始终允许」绑定定义摘要 |
| 内核持凭证吗 | 不。执行仍是排水器调门，凭证只在门里 |

### 8.2 操作步的动作审批：规则一条不改

| 情形 | 结果 |
|------|------|
| `low` 且 Operation 声明可自动批准，规则未关 | 自动批准，排队执行 |
| `medium` | 待审批。持有该门范围、角色过 `approve` 最低角色（操作员）的人可批；请求人满足这两条时默认可以自批（`requester_can_approve` 默认真），工作区可改为不许。**请求人是成员时批不了**，要等别人 |
| `high` | 待审批。请求人默认**不能**自批，他是所有者也不行；必须是人，批准要写理由 |
| 请求人范围不含这个门 | `denied`，步骤 `failed(action_refused)`（开始前的授权检查通常已经先拦下） |

所以「请求人能否自批」对操作步的回答是：和他让 Worker 做同一件事时完全一样。**审批步的通过不能替代这条限制**：前面有一个审批步、哪怕是别人批的，
后面的 `high` 操作步照样进待审批，请求人照样不能自批；审批步写了 `requesterMayDecide: true` 也只管那个检查点，不放宽任何动作的自批规则（I-G14）。RS1 沙箱演练发现 2（高影响操作开始前给工作区定好第二个审批人）对操作步同样成立。

### 8.3 审批步：谁能决定

审批人的来源只取**已有的授权关系**，不新造一种：

| `approver.kind` | 谁能决定 | 请求人能否自己决定 |
|----------------|---------|------------------|
| `requester` | 目标的请求人 | 能，这就是定义：一个计划内的「我看一眼再继续」 |
| `gate` | 能在这个门上批准动作的人：工作区所有者，或持有该门授权且角色过 `approve` 的 `minRole` 的人（与 I14 同一个谓词 `approverHasScope`） | 默认**不能**，是所有者也不行；条目写 `requesterMayDecide: true` 才能，确认卡上会写明 |

两种都要求决定者是 `human` 主体、走人工通道、没有被停用；授权在**决定时**现算，不是在请求建出来时。
`decide_step_approval` 的最低角色是成员：成员能提出和确认目标，`requester` 种类的检查点他必须自己能决定，否则缺省值就是一条死路（UX 席位指出）；`gate` 种类走 `approverHasScope`，它自己就含 `approve` 的最低角色与所有者规则，所以能力放到成员不会放宽门这一侧。检查点没有动作种类，只认**整个门**的授权，不认只覆盖某个动作种类的授权。
读的一侧（`get_step_approval`、`list_step_approvals` 的「有权决定的人」）必须用同一个 `approverHasScope`：动作请求今天的可见性谓词不含角色，靠能力的最低角色（操作员）补上，这几个新能力的最低角色是成员，照抄那个谓词就少了一半。
建请求时也算一遍只为了发通知和发现「现在没有任何人能决定」。

`gate` 这一种把审批人的范围借给了门：一个和任何门都无关的检查点，第一版只能用 `requester`。只要所有者、按角色、按人指定这几种都没有做（F2）。

### 8.4 可见性

目标只有请求人与所有者读得到（现状 14）。`gate` 种类的审批人可能两者都不是，所以 StepApproval 自带一份**最小投影**，不借目标的读权限：

- 给所有有权决定的人看：`prompt`，并写明它是谁写的（请求人、入口智能体还是规划器）；目标陈述的一行（与动作审批卡今天带的 `fromGoalStep` 同一个截断口径，`readGoalStepsOf`）；请求人是谁；
  排在这个审批步后面、中间没有另一个还没回答的审批步的操作步（直接依赖它的，和隔着别的步骤的）。操作步的细节（门、Operation、固定参数、绑定来源、已解析的值）**按门收窄**：只对这位审批人有范围的门列出（按那个操作步的动作种类核 `approverHasScope`，与它的动作审批同一个判定），
  这才是那些操作步若要审批时他本来就读得到的内容；别的门上的只写「后面还有一个动作在别的门上」，不带参数与绑定。今天一条动作请求只有所有者、请求人、持有匹配授权的人读得到，投影不能比它宽。
- 只给请求人与所有者看（他们本来就读得到目标）：上游 Worker 步骤的输出预览。
- 显示走现有的遮蔽（`statementLine`、`shownFreeText`），参数在服务端遮蔽过才给出，遮了几处由控制台数；通知里不带 `prompt` 与参数。
- 卡片内容有一个摘要，**按这位审批人自己的那份投影算**：否则他会因为看不到的改动收到 409，手里还拿着由他无权看的参数算出的摘要。审批步等待期间目标可以被暂停和修订（不碰审批步与依赖它的步骤也行），上游绑定也可能刚好解析出来，所以决定那一刻服务端现算的内容不一定是他屏幕上那一张：
  决定时回传摘要，不同就 409，界面重新显示（I-G15；先例是 `publish_operation`、`publish_procedure` 的 `draftDigest`）。

没解析出来的绑定在卡上写明「运行时取自步骤 X，批准时看不到」，不留白。

**已知的限制**：不是请求人也不是所有者的审批人看不到上游 Worker 的输出，「巡检结果没问题就继续」这类问题他只能凭 `prompt` 判断。第一版不解决（让计划作者点名把上游输出的某几个字段给审批人看，
要先定这些字段出目标可见范围时的脱敏规则），用两处文案兜住：编辑审批步时写明「审批人看不到前面步骤的结果，要他判断的内容请写进问题里」；卡上写出请求人是谁，方便去问。

### 8.5 三条底线

- **agent 与内核进程不持凭证**：不变。操作步让内核多了一个「发起请求」的动作，没有多任何凭证。
- **触及有凭证、内部或有状态系统的动作必经审批**：不变，且由 I-G14 钉死没有第二条批准路径。
- **隔离与审计只增不减**：新增的每个转移都写审计；新增的读路径只有 8.4 那份投影。

## 9. 运行语义

### 9.1 计划检查（提出、修订、从流程生成时都过）

操作步：门存在且启用；Operation 已发布、是执行类、没被平台禁用；`digest` 等于当前已发布定义的摘要（调用方不给则由内核写入，给了不等就拒绝；修订时这一项与「已发布、未禁用」只查新增或改动的条目，见下面「修订里原样保留的步骤」）；
固定参数不带凭证与 `[redacted]` 标记（现有规则）；绑定来源是它依赖的、声明了 `outputSchema` 的 Worker 步，落点在 `params` 里；
绑定取到的值只要带这个标记就暂停：Worker 步输入放行「标记夹在别的文字里」的那条例外（遗留 1215，`goal/bindings.ts`）不适用于操作步（参数会原样发给外部系统），实现时补一条测试；
`reconcile.check` 与步骤验收按现有规则检查；目标是只读运行则拒绝。按 `params_schema` 预检固定参数是建议项（现状 19：内核今天不做，待实现时核）。

审批步：`prompt` 非空且不带疑似凭据；`gate` 种类的门存在；`timeoutSeconds` 在范围内。

提示（不拦）：`step_action_needs_approval`（这一步执行时还要等动作审批，按现在的规则预估，不是承诺）、`approval_unseen_binding`（审批步之后的操作步有绑定来自
审批时还没完成的步骤，审批人看不到那些值）、`step_approval_no_approver`（现在没有任何人能决定，算准入拒绝）、`step_operation_changed`（定义已不同于钉住的，算准入拒绝）。
现有的 `step_gate_not_held`、`step_account_not_connected` 对操作步的门同样给出。

另有三条是 UX 席位评审时指出的死路，计划检查要在提出计划时就说出来，不等跑到那一步：

- **没有别人能批**：预估按这位请求人的角色算，并算出「除了请求人，现在有几个人能批」。操作步执行时要审批、请求人自己批不了（`high`，或他是成员）而别人为 0 时，
  给醒目提示 `step_action_no_other_approver`（不拦，但写明「现在没有别人能批这一步，它会一直等到过期」）。审批步的 `step_approval_no_approver` 是准入拒绝，
  提示里带下一步：改成由请求人决定，或请工作区所有者把这个门授权给另一位操作员。
- **等待时限超过用时预算**：等审批的时间算在墙钟里（9.9），定时任务的默认用时预算以分钟计（`prompt` 种类默认半小时），而审批步默认等 24 小时。
  审批步的 `timeoutSeconds` 超过目标的 `maxWallClockSeconds` 时提示 `approval_outlasts_budget`，确认卡与定时任务表单给出一键把用时预算改到够用的值。
  第一版不把等人的时间从墙钟里扣掉：那要改 I-G6 的计法，等有真实数据再议。
- **预估不出来**：参数里有运行时才知道的值（绑定未解析），预估写「要等前面的步骤出结果才能确定」，不给肯定的结论。

`approval_outlasts_budget` 不只比单个审批步：按依赖链上最长的一条加总，串着的审批步各算自己的时限，执行时要审批的操作步按动作审批的 24 小时算。
等人的时间不从墙钟里扣也不是死路：请求人用 `revise_goal` 提交同一个计划加更大的预算，没变的步骤保留原来的 StepRun，正在等的审批不受影响，再恢复即可（内核席位核过 `revise.ts`）。

**修订里原样保留的步骤**（内核席位指出）：修订时 `validatePlan` 先检查新计划里的每一步，之后才分出哪些是保留的。门的接口清单一刷新，常常几个 Operation 的摘要一起变，
所以摘要与「已发布、未禁用」的检查**只针对这次修订新增或改动的条目**；原样保留的沿用存着的摘要，其中还没开始的由开始时的同一行比较把关（9.2 第 3 步）。
不这样写的话：计划里有一个已成功或正在等审批的操作步，条目没动而摘要已旧，整个修订被拒，连「同一个计划只加预算」都过不去；把已成功那一步的摘要改成新的又会被 `splitSteps` 拒绝，照它的提示换新 key 就会把动作再执行一次。
控制台做「按新定义重新钉」时，只去掉要重钉的那一步的摘要，别的条目原样带回。

### 9.2 开始一个操作步（推进器阶段 D 的一个分支）

本节已按凭据席位 2026-12-22 的评审改过（PR #1866）：照最初的写法实现，平台发起会在四处比 Worker 发起松，都是「在别处单独做、共用函数带不过来」的检查。
席位在临时库上按原写法跑过其中三处（授权锁、评测封存的暂停、摘要的窗口），都能走到 `auto_approved`。下面每一步后面标了它堵的是哪一处。

同一事务：

0. **先拿请求人的授权锁**（`lockIssuingAuthority`），放在推进事务的第一句、`lockGoalRun` 之前：仓库的次序是授权锁在前。Worker 步的 Handle 在提交后由 `spawn.ts` 在这把锁下铸，`request_action` 也先拿它；
   操作步没有后面那一道，所以这把锁必须在这里拿。不拿的后果：请求人在「读授权」与「写请求」之间被停用，停用先提交，请求仍然落库并被执行（排水器执行时不再核请求人）。
   **每次推进都拿，不先判断这次会不会开始操作步**（内核席位 2026-12-22 定）：请求人在事务开始前就已知，这把锁是共享的，推进事务里不调外部，持有时间短；先判断要多读一次，还留窗口。
   席位加上这一句跑了推进器现有的 129 条集成测试，全过。不把操作步的开始放进单独的事务：那要把阶段 D 的检查重做一遍，I-G9 与 I-G11「同一事务」的依据也没了。
   共用函数自己不拿这把锁（它跑在行锁之后，自己拿会把次序反过来），只核对本事务已持有，没有就抛错。
   这个核对只对 `handle` 与 `platform` 两种来源：人经人工通道直接调 `request_action` 是第三种来源，今天不拿授权锁；`platform` 不能落进 `human` 那一支。
   内核席位在临时库上试过：用 `pg_locks` 能准确查出本连接是否持有这把锁（实例号是有符号的哈希，要转成无符号再比，并限定锁的子号与当前库）；不分来源的话，人工通道的请求会被拒（952 条相关集成测试红 26 条）。
   另一种写法是让人工通道也先拿这把共享锁，核对就不用分来源，同一批测试全过。两种都行，由抽共用函数的那个 PR（GO19b-1）选一种；核对函数放在 `lockIssuingAuthority` 旁边，锁的编号只在一处写。
1. 锁 GoalRun 与 StepRun 后，开始前的检查，任一不过都不建请求、不占尝试：
   - 请求人能开始工作（`requesterStartAuthority`），对这个门现在能执行；否则 `paused(authority_lost)`。
   - **评测封存的暂停**（`hasActiveSealHold`）：`requesterStartAuthority` 不看它，步骤尝试、规划、评审、定时发起四处今天各自单独核。有暂停就 `paused(needs_decision)`，并照现有做法记 `writeProbeHoldRefusal`。
   - **只读目标**再核一次 `goal_runs.read_only`：Worker 步在运行时还有 Handle 兜底，操作步只剩计划检查一道，所以开始前再核，库里另加守卫（第 12 节）。
2. 组装参数（现有的 `assembleStepInput` 规则：取不到值或值被凭据复核算上，`paused(needs_decision)`，点名绑定）。
3. 调**共用的受治理函数**建请求，传：来源 `platform` 与请求人、门、Operation 名、参数、**期望的定义摘要**（计划里钉住的）、`stepRunId`、`step_attempt = attempt_count + 1`。
   - **范围由函数自己算，不收调用方给的现成范围**：来源是 `handle` 时用 Handle 的范围，是 `platform` 时由请求人现算，两种都过 `narrowScopeToExecutableGates`。
     请求人是所有者时按的是他的 Grant，不是人工通道那句「所有者覆盖一切门」。
   - 函数里做完 `request_action` 今天做的全部：角色能不能到这个门（`assertRoleMayReachGatekeeper`）、门已登记、平台没有禁用（`assertOperationEnabled`）、Operation 已发布且是执行类、
     MCP 信任、请求人的 `autoApproveLow`、AgentPolicy 的上限与 AgentProfile 的排除项、目标实例、`resource_scope`，然后 `requestAction`。
   - **钉住与建请求用同一行比**：函数读到已发布定义的那一行，它的摘要既要等于期望的摘要，也是写进请求 `operation_digest` 的那一个；不等就返回「定义变了」，不建请求。
     不能由推进器先比一次、函数再读一次：两次读之间另一个事务可以发布新版本，建出来的请求带的是新摘要，I-G13 就落空了。
   - 返回：新建的行、回放的旧行（见 9.3）、或一种不建请求的结论（授权不够、定义变了、Operation 不可用）。
4. 按结果写步骤：建了行就到 `waiting(approval)` 或 `failed(action_refused)`，`attempt_count + 1`，并**在 StepRun 上记下这次尝试对应的请求 id**；
   授权不够 `paused(authority_lost)`，定义变了或不可用 `paused(needs_decision)`（第 11 节），都不占尝试。
   共用函数抛出的错在这里接住并转成对应的等待或暂停，不让它回滚整次推进、累计到连续五次失败。只接点了名的几种（`ActionInDoubtError`、门被停用、Operation 不可用），
   并包一个 savepoint（先例是 `goal_planning_round`）；「没持有授权锁」是程序错，不接，让它抛出去。
   接住 `ActionInDoubtError` 之后推进器要自己记一行拒绝的审计，写明是哪条请求结果不明：`request_action` 被这样拒绝时那一行是 `dispatch.ts` 另开事务记的，推进器不经过那里。在 savepoint 回滚之后写，才留得下。

提交之后没有推进器要做的事：`ActionRequestUpdated` 事件让排水器去执行或让审批人收到通知，请求离开在途状态时现有的唤醒消费者把目标置到期。事务里不调门（遗留 1074 的规则）。

**共用函数是这次改动里风险最高的一处，单独一个 PR 先做**：把 `requestActionHandler` 里从「角色与范围」到 `requestAction` 的这一段，
提成一个不带调用方上下文的函数（建议放 `application/gates`，与 `execute-access.ts` 同处；`application/goal` 不能反过来依赖 `application/gateway`）。
`request_action` 与推进器都调它，行为不变的纯重构，现有测试全过即验收。**不允许出现第二份授权判定**：推进器不拼 `requestAction` 的输入、不自己算范围，
它能给的只有「谁、哪个门、哪个 Operation、什么参数、期望哪个定义」。

### 9.3 幂等与重复执行

| 情形 | 保证来自 |
|------|---------|
| 同一个到期的目标被推进两次 | 第二次看到步骤已不是 `ready`；GoalRun 行锁 |
| 内核在建请求和提交之间死掉 | 同一事务，整体回滚，租约到期后重来 |
| 重试（上一条 `not_delivered`） | 新的尝试号、新的一行；业务动作身份相同，`requestAction` 见上一条已终结且没到过门，照常新建并重新过策略 |
| 上一条已 `executed` / `verified`，步骤却又被要求开始（人点名重做，例如步骤验收没过） | `requestAction` 按身份回放已执行的那一行，不执行第二次（I-G4；内核席位在库上确认：前一条是 `executed` 或 `verified` 时返回原行，是 `expired`、`rejected`、`denied`、`withdrawn` 时建新行）。回放的行带**旧**尝试号，所以判步骤读 StepRun 上记下的请求 id（9.2 第 4 步）；这次尝试的效果是「不再执行，只重新验收」。**要再执行一次只能修订计划**，给这一步换新条目：现有的「重新执行」决定走不通，数据库只许它跟在 `effect_absent` 后面（governance/0023） |
| 上一条结果不明且未核对 | 新调用 409（`ActionInDoubtError`），先核对 |
| 排水器重放 `executing` 的行 | 门按请求 id 的幂等存储（遗留 287、R-48），与步骤种类无关 |
| 同一尝试两条请求 | 唯一索引（I-G12） |

### 9.4 等待与超时

没有新的定时器，也没有新的扫描：

| 等什么 | 上限 | 到了之后 |
|--------|------|---------|
| 动作审批 | 24 小时（现有） | 请求 `expired`，步骤 `failed(action_refused)`，等人 |
| 门执行 | 门调用 60 秒，卡住的 `executing` 由现有的回收处理（R-48） | `executed`、`not_delivered`、`refused` 或 `outcome_unknown`，各走 9.5 |
| 步骤审批 | `timeoutSeconds`，默认 24 小时，5 分钟到 7 天 | StepApproval `expired`，步骤 `failed(not_approved)`，通知请求人 |
| 整个目标 | 墙钟预算（I-G6） | `paused(budget_exhausted)`，原样 |

步骤审批的到期**只由推进器转移**（StepApproval 到 `expired`、StepRun 到 `failed(not_approved)`，同一事务），目标在跑还是暂停都一样：推进本来就覆盖暂停的目标，而且不看目标状态就先结算 `running` 与 `waiting` 的步骤。
目标在跑时到期时间并进 `next_tick_at` 的候选；推进器只给 `running` 的目标排计时，所以暂停的目标靠周期对账扫描把它置到期（第 16 节），最多晚一个扫描周期。
扫描自己不改行：它是跨工作区的裸语句，没有工作区上下文，按现有规则只写 `next_tick_at`，凡是改行、写审计与通知的都在推进里、在请求人的工作区上下文内做（内核席位指出，最初的写法让扫描去转移，破了这条规则）。
`decide_step_approval` 自己也核到期时间，过了就 409，不靠那一行已经被转成 `expired`。超时从不等于通过，也从不跳过（I-G15）。

目标暂停期间（包括所有者下的暂停）：决定**可以记录**，步骤随之成功或失败，但暂停的目标不开始任何新步骤，所以一条决定不会让被叫停的目标动起来。到期照墙钟走，不因暂停顺延。
决定由决定函数自己转移：StepApproval 的终结和 StepRun 的转移写在同一个事务里（锁 GoalRun 与 StepRun），并在同一事务里把目标置到期（`markGoalRunDue`），否则在跑的目标要等到下一次计时才往下走。

### 9.5 失败分流

| 步骤 | 发生了什么 | 分类 | 之后 |
|------|-----------|------|------|
| 操作步 | 请求没到门 | `transient` | 推进器退避重试，次数未满（默认 3） |
| 操作步 | 门明确拒绝、动作审批被拒或过期、策略拒绝 | `action_refused` | 等人：重做、改计划、结束 |
| 操作步 | 结果不明 | 先 `waiting(reconcile)` | 9.6 |
| 操作步 | 步骤验收没过 | `verification_failed` | 等人。重做只重新验收，动作不会再执行（9.3）；要再执行，走修订 |
| 操作步 | 定义变了、绑定取不到值 | 不占尝试 | `paused(needs_decision)` |
| 操作步 | 授权没了 | 不占尝试 | `paused(authority_lost)` |
| 审批步 | 被拒、到期 | `not_approved` | 等请求人：重问、改计划、结束。推进器不重问 |
| 审批步 | 没有人能决定 | 不占尝试 | `paused(needs_decision)` |

`not_approved` 之后**不开规划轮**：有人说了不，平台不去想怎么绕过去（与 I-PL5 同一个立场；规划器的触发条件里排除这个分类）。

### 9.6 结果不明的核对

原样复用 GO3c、GO3d：操作步声明了 `reconcile.check` 就由平台观察，看到效果记 `effect_seen`，步骤按已执行继续；没声明、没看到或看不了，`paused(awaiting_reconcile)` 等人。
删除类动作的「门确认不存在」规则（I-AB1）同样适用。平台从不自己重新执行。

### 9.7 补偿

第一版没有自动补偿（S11 方案 §4.8 的决定不动）。已经执行的操作步，目标之后失败或被取消，外部效果留在那里，目标页逐条列出。
要撤回，是请求人修订计划加一个操作步去调反向的 Operation，照常过策略与审批。GO19b 的贡献是这一步不再需要起 Worker。

### 9.8 取消、修订、迟到

- **取消**：操作步未开始的请求同一事务撤回，`executing` 的等它终结（现有）；未决的 StepApproval 同一事务 `withdrawn`。
- **修订移除操作步**：同取消。「让它跑完」对操作步的意思是逐条放行它未开始的那一条请求（现有的 `release`），没有 Task 可跑。对审批步没有「让它跑完」。
- **修订的分类**（规划器的修订由平台判大小）：新增或改动的步骤是操作步，算 `execution_step`（大）；审批步被新增、改动、移除，或有步骤改得不再依赖某个审批步，
  算新的理由 `approval_step_changed`（大）。大修订只有请求人能接受。人自己做的修订不受限，但移除或绕开审批步会写进修订的审计与时间线。
- **修订一个动作已执行过的操作步**：动作已经执行、但步骤没成功（验收没过、在核对）时，任何改动它条目的修订（包括只重新钉摘要）都会取代旧 StepRun、换成新的动作身份，于是**会再执行一次**。
  确认卡点名「这一步的动作已经执行过一次」，它也是大修订。
- **迟到的决定**：步骤已被取代或取消，409，不动任何东西。
- **通过之后的改动**：审批步已通过，之后有人改了依赖它的操作步，时间线和确认卡写明「这一步在审批之后改过」。已结束的步骤不能在原 key 下改，所以审批人看过的、来自已完成步骤的值是稳的；
  规划器的修订若改了一个还没结束、且给操作步供绑定的步骤，也判大修订（理由归 `execution_step`）。

### 9.9 预算

操作步与审批步的每次尝试计入步骤预算，不花 token，不占请求人的并发 Worker 配额。现状 15 的计数只数 Task，要改成覆盖三种步骤
（读所有 StepRun 的 `attempt_count` 之和，含已取代的；内核席位核过：对 Worker 步它等于今天数出来的 Task 数）。巡检里 I-G6 数步骤的那一处一起改。墙钟照常走，等审批的时间算在内。
token 的两处闸要跳过不花 token 的步骤：`startSteps` 在 token 用完时整个停下、剩余额度按所有待开始的步骤平分，这两处都不该算上操作步与审批步，否则一个 token 用完的目标连不花 token 的步骤也开始不了。这等于说 token 用完之后操作步仍会开始并执行动作：I-G6 的机制栏随实现补一句「token 预算不拦不花 token 的步骤」，确认卡在预算处写明。

### 9.10 定时任务与只读运行

- 只读运行的计划不能有操作步（计划检查拒绝；只读定时任务引用这样的流程时，激活即被拒）。审批步可以有。
- 非只读的定时任务引用带操作步的流程：每次到点建的计划照样过检查，每个动作照样过策略与审批，没有任何预批（I-T3 不变）。
  流程版本钉住了 Operation 定义（第 11 节），定义变了之后到点的那次运行在计划检查处失败并通知创建人，等他发布新版本并重新确认定时任务（I-T4 不变）。
- 等审批期间目标没有结束，同一定时任务下一次到点按现有规则记 `overlap` 跳过（I-T5）。带审批步的流程不适合高频定时，控制台在选流程时提示。
- 「已汇报」的结束方式仍只给没有执行步骤的只读运行：有操作步的计划不可能是只读运行，条件自然不成立。

## 10. 与验收、评审、规划器的关系

| 对象 | 关系 |
|------|------|
| 目标级验收（I-G5） | 不变。操作步是平台执行的，验收观察也是平台做的，但依据是观察留下的 Observation，不是执行方的自报；「执行者不是验收者」原本防的是 Worker 给自己打分，这里没有打分的一方 |
| 步骤级验收 | 操作步可以声明（「执行完看一眼生效没有」），复用 GO4b 的整套轮次。审批步不能声明 |
| RS2 的计划规则 ③ | 「含执行类步骤的计划至少有一条期望变化的检查」：操作步一律算执行类步骤 |
| 评审检查（GO18） | `subjects` 只能是 Worker 步。评审通过与否和审批步无关 |
| `requester_confirm` | 回答「做成了没有」，在所有步骤之后。审批步回答「能不能继续」，在步骤之间。一个计划可以两者都有 |
| 规划器（I-PL） | 可以在修订里写这两种步骤，但一律是大修订，自主轮（`apply_minor`）永远不会替人采纳。它的输入里审批步只有状态与原因代码，没有拒绝理由的原文（I-PL7 的口径：只给代码） |
| 入口智能体 | 可以在 `propose_goal` 里写这两种步骤；它决定不了任何一个。提示词「编排」一节补一段何时用操作步、何时用 Worker 步（要判断的用 Worker，参数在计划时就确定的用操作步），过 prompt-contract 守卫与一轮真实模型回归 |
| 先例（`find_goal_precedents`） | 不变。步骤种类随计划进先例的摘要 |

## 11. Procedure 模板与定义钉住

**模板字段**（`packages/shared/src/procedure.ts`）：操作步加可选的 `key`、`dependsOn`、`params`、`bindings`（可取自 `$params`）、`reconcile`、`acceptance`、`maxAttempts`；
审批步加可选的 `key`、`dependsOn`、`approver`（缺省 `requester`）、`timeoutSeconds`，`description` 就是 `prompt`。不写 `dependsOn` 时等前一步，也等它取输入的那几步（GO19b-4 起，见 §12），三种步骤一样。
`fromProcedure` 不再因为这两种步骤拒绝；`usesPlanTemplateFields` 把它们算进去，发布时照样预检「它生成的计划」。

**钉住**（I-G13）：Worker 步钉的是定义的版本号，操作步要钉的是 Operation 的已发布定义。

- 流程发布时，内核为每个操作步记下当时已发布定义的摘要（存在版本行的一个新列里，不改 `content`，发布人核对过的草稿摘要语义不变）。
- 从流程生成计划时把摘要带进计划条目；手写的计划由内核在建修订时写入。
- 开始步骤时比较。不同就停：目标 `paused(needs_decision)`，原因写明是哪一步、哪个 Operation 的定义变了，通知请求人。这一步还没开始（仍是 `ready`），没占尝试，也没有请求行。
- **停下后怎么恢复**，三条路，都由请求人走，不会永久卡住：
  1. **修订计划**（常规做法）：请求人对这一步提交修订，内核按当前已发布的定义重新钉。操作步的修订一律是大修订，确认卡上列出新旧定义在治理字段与参数 schema 上的差别，
     请求人确认即恢复。步骤还没结束，可以在原 key 下改；实际效果是旧 StepRun 被取代、同一个 key 建一条新的：尝试数从 0 起，动作身份是新的，占一次修订预算（与 `revise.ts` 现有规则一致，内核席位核过）。
     修订里只动这一步的摘要，别的条目原样带回（9.1「修订里原样保留的步骤」）。
  2. **结束或取消目标**：不想按新定义执行时。
  3. **定义被改回去**（摘要重新等于钉住的）：请求人直接恢复目标，开始前的比较自然通过。
- 流程本身要另发新版本才会重新钉，那是流程属主（发布人）的事，只影响之后生成的计划，**不是**恢复当前这个目标的前提。
  定时任务发起的运行同理：这一次由创建人按上面三条路处理；之后到点的运行在计划检查处失败并通知创建人，直到流程发了新版本且定时任务被重新确认（I-T4）。
- 没有人处理时，目标停在暂停，墙钟预算照走；它不占并发，也不挡别的目标。暂停本身已有通知与「待我处理」入口，不另加超时自动结束。
- GO19 之前发布的流程版本没有钉住的摘要，带操作步的照旧不生成计划，提示「发布一个新版本」。它们今天本来就生成不了，没有回退。

钉住管的是 Operation 的**定义**，不管门的地址、账号、信任级别与策略；那些按执行时的现状走，和 Worker 发起的请求一样。

这是有摩擦的：门的接口清单一刷新，Operation 的摘要就变，引用它的流程要重新发布。取舍和遗留 218 给「始终允许」定的一样：换了定义，就要有人再看一次。
放宽的方向（只在变严时放行，用现成的 `OPERATION_FIELD_RULES` 判方向）留到有真实摩擦数据之后（F4）。

## 12. 存储、迁移与回滚

| 迁移（模块） | 内容 |
|-------------|------|
| goal | `step_runs.kind`（`worker` / `operation` / `approval`，默认 `worker`，不可变）；操作步这次尝试对应的请求 id；`waiting_reason` 的取值加 `step_approval`，`failure_category` 加 `not_approved`；步骤成功的守卫按种类补条件（操作步：这次尝试的请求已执行或核对为已生效；审批步：这次尝试有 `approved` 的 StepApproval） |
| goal | 新表 `step_approvals`：工作区、目标、StepRun、尝试号、状态、`prompt`、审批人声明的快照、请求人、到期时间、`decided_by`、`decision_id`、拒绝理由、卡片内容摘要；转移守卫；RLS 按工作区，另按「请求人、所有者、或有权决定者」限制读 |
| governance | `action_requests.step_attempt`；`actor_runtime` 的取值约束；平台来源的 CHECK、触发器（`on_behalf_of` 是目标的请求人、步骤种类是 `operation`、目标不是只读）与唯一索引（I-G11、I-G12）；`decision_subjects` 的守卫与 `decisionVisibleSql` 各加 StepApproval 这种主题，**和建表同一个 PR**：没有对应的种类会落到「工作区可见」 |
| task | 触发器：非 `worker` 步不能有 Task（I-G10） |
| worker | 流程版本行上钉住的 Operation 摘要 |
| linkage | 通知种类 `step_approval_pending`、`step_approval_decided` 与指向 StepApproval 的主题类型 |

- **不回填**：现有 StepRun 都是 `worker`，现有请求的 `step_attempt` 为空，现有计划不带 `kind`，读出来就是 Worker 步。
- **`actor_runtime` 的约束**要先确认库里只有 `human` 与 `pi`：迁移里先数，有别的值就失败并报出来，不静默放过；主机升级前的只读预检加这一条计数。
- **线上契约**：`PlanStep` 的形状变了（并类型）、通知种类、三个新能力，`pnpm contract:snapshot` 与 `capability-matrix.yaml` 随对应 PR 更新。0.x 期间不标破坏性变更（既定做法）。
- **回滚**：新列可空、新表旧版本不读、放宽的 CHECK 旧版本不会写出新值，所以**没有用到新步骤种类的库**可以直接回滚到上一版。
  用到了的，旧版本的行为是这样（内核席位用现在的代码跑了带 `kind` 的计划）：
  - 推进**不抛错**，马上 `paused(needs_decision)`：还没开始的步骤写计划条目读不了，已经在跑或在等的写「这次尝试没有 Task（I-G1）」。不会走到遗留 356 的五次计数。
  - 抛错的是**读**：`get_goal` 报存着的计划解析不了，**已经结束的目标也一样**，目标页打不开；修订同样读不了旧计划。所以「回滚前结束或取消」救不了读。
  - 已批准或在排队的平台请求，旧版本的排水器照样执行（执行侧只看请求行）。
  - 历史行会让旧版本的 I-G1、I-G9 巡检一直报数。
- **做法（建议，内核席位倾向这个）**：GO19-0 的契约 PR 先发一版**只认得新种类、自己不产生它**的读代码（计划 schema、`get_goal`、巡检按种类分开），之后带行为的版本要回滚时只退到这一版，读的问题（目标页打不开、修订读不了、巡检误报）就不发生。
  它不解决另外两条：这一版不会推进新种类的步骤，等着的操作步与审批步所在的目标仍会暂停；已批准或在排队的平台请求仍会被执行。所以退到这一版之前仍要过下面预检的后两项。
  这一版之前的版本不再是回滚目标，写进那次主机升级的说明。
- **GO19-0 实际做成的样子**（2026-12-23，与上面有出入的以这里为准）：
  - 不带迁移。步骤的种类从它所在修订的计划条目读（条目没写 `kind` 就是 Worker 步），`step_runs.kind` 留给 GO19a-1 加；加了之后两处要一致。
  - 写与读用两份 schema。`propose_goal`、`revise_goal`、`propose_procedure` 的入参照旧，只收 Worker 步和原有的流程字段（连 `kind: 'worker'` 也不收）；存着的计划与流程用认得全部种类的 schema 读。
    所以**之后的版本存 Worker 步时不写 `kind`**：写了，这一版的目标页读得了，但把计划原样发回来修订会被拒。
    目标规划器的报告不走那几个入参，写了也收：`parsePlan` 在存之前把它去掉。
  - 推进到操作步或审批步（没开始的、在跑的、在等的、失败待重试的）就 `paused(needs_decision)`，步骤状态不动；请求人能取消、结束，升级回来后能继续。
    正等着检查点的目标由对账扫描置到期，随即暂停，不等到检查点过期那一刻；**GO19a-1 要把扫描的这一条改成只管已有决定或已过期的**，否则每次扫描都会推进一次正常等着的目标。
    确认这样的计划被拒并点名步骤，目标规划器不为这种步骤开规划轮。
  - 控制台只读显示两种步骤，写明暂停的原因；「确认并开始」停用并说明，「修订计划」不提供。
- **GO19a-1 第一片实际做成的样子**（2026-12-25，与上面有出入的以这里为准；只有运行与数据库这一半，决定、通知、读的能力在第二片）：
  - 迁移 goal/0028、task/0023、governance/0051。`step_runs.kind` 不由写的人给：插入触发器按「引入它的那个修订」里的计划条目写，写什么都被改成计划说的；之后不可变沿用 goal/0025 的身份守卫。
  - 归属：Decision 的 Activity 种类是 `goal.step_approval_decision`，`decision_subject` 把它归到目标（`decisions.goal_run_id`）。没有另加「StepApproval」这种主题，`decisionVisibleSql` 也没改：它按这一列判，
    所以退回去的旧版本同样按目标限制谁能读。`step_approvals_guard` 要求批准与拒绝所依据的 Decision 写明这个目标，写漏了批不成。
  - 谁能读一条询问：请求人、所有者、决定过的人、持有那个门的有效 Grant 的人（行级策略）。角色够不够由能力判，和动作审批同一个判断（`approverHasScope`）。
  - 「没有人能决定」用动作审批的同一套持有人计算：所有者总算一个，所以只在请求人自己是唯一所有者、计划又不许他决定时出现。目标暂停，步骤留在 `ready`，不占尝试。
  - 步骤被取消或被修订移除时，推进与修订的代码先撤回并记审计；另有触发器兜底，管的是退回去的旧版本结束这一步的情形（它不认识这张表）。
  - 对账扫描：只有到期的、或已决定而步骤没动的才置到期；目标暂停时也查。token 用完那一条，等着检查点、后面的 Worker 步都还没轮到的目标不算。
  - 推进器先问检查点、再看 token：token 用完时检查点照问，等它通过、轮到 Worker 步时才 `paused(budget_exhausted)`。
  - 入口还没开：`propose_goal`、`revise_goal` 的入参不收审批步；规划器的报告只能原样保留或移除已有的，新增或改动被拒（`newApprovalStepProblems`）。GO19a-2 开入口时三处一起放开。
- **GO19a-1 第二片实际做成的样子**（2026-12-25，与上面有出入的以这里为准；读、决定、通知、修订的分类。入口仍关着）：
  - 三个能力的最低角色都是成员，只在人工通道，服务主体也不行。审计员角色低于成员，用不了这三个，他从 `audit_query` 看到谁决定了什么。智能体从 `get_goal` 读到步骤上的检查点，`mayDecide` 对它一律是 `false`。
  - 卡片摘要盖住：目标陈述那一行、哪一步、第几次问、问什么、谁写的、请求人、问谁、上一次的结果、上游输出预览（只有读得到目标的人有）。名字不进摘要：改个显示名不该让人重看一遍。
    8.4 里「直接依赖它的操作步」那一段随 GO19b 加，加的时候要进摘要。
  - 「谁写的」有三种：计划的第 1 版由请求人在对话里让智能体提的，写入口智能体；目标规划器提的修订，写规划器；其余写请求人。
  - 同一个人用同样的答案和同样的理由再答一次，返回 `changed: false`，不写第二条；换了理由或换了人是 409，后写的话不会被悄悄丢掉。
    Decision 按目标限制谁能读，它的 Activity 全工作区可读，所以 Activity 的 metadata 只有 `goalRunId`；理由在 Decision 的 `rationale` 里，和动作审批、`end_goal` 一样。
  - 不同意让正在跑的目标当场暂停（`needs_decision`），不等下一次推进。目标本来就停着时照样收下答案，恢复之前什么也不开始；答案不等于恢复。
  - 通知：建出来时通知此刻有权决定的每个人；一旦有结果，把这些人的那条标为已读，决定的人事后没了权限也标。请求人收到 `step_approval_decided`（同意、不同意、到期），自己决定的和自己撤回的不通知（I-NT5）。
    别人不同意或到期时请求人还会收到 `goal_paused`，两条说的是两件事；要不要在铃铛里并成一条由 GO19a-2 定。为了不把请求人自己的不同意再以 `goal_paused` 告诉他，`GoalRunUpdated` 的暂停带上了是谁的动作造成的（`actorPrincipalId`）。
  - 提示两条：`step_approval_no_approver`（现在没有人能决定）和 `approval_outlasts_budget`（检查点最长的等待加起来超过墙钟预算，带 `waitSeconds`）。一个接一个的检查点相加，并排的取最长；已经问过的不再算。
  - 修订的分类：检查点被新增、改动、移除，或一步不再等一个还没通过的检查点（直接的、隔着别的步骤的都算），规划器的修订就是大修订，理由 `approval_step_changed`。
    人自己的修订不拦，修订的审计载荷 `approvalSteps` 写明增、改、删、绕开了哪些。
- **GO19a-2 实际做成的样子**（2026-12-26，与上面有出入的以这里为准；控制台决定检查点，并打开入口。staging 的 S17 在它的第二个 PR 里）：
  - 打开的是三处：`propose_goal`、`revise_goal` 的入参收审批步，规划器的报告可以新增和改动检查点（`newApprovalStepProblems` 去掉）。流程（`propose_procedure`、`fromProcedure`）仍只收原来的步骤种类；操作步仍被拒，等 GO19b。
  - 审批人写成某道门时，只要这道门在工作区里就行，不看它连不连得上（`existingGatekeeperIds`）：谁有资格由门的 id 决定，控制台列得出的门不该被拒。
  - 决定的地方有两个：自己的检查点在目标页上答，别人的在「审批中心 → 检查点」答；铃铛、「今天」和通知都通到这两处。人的回答写「同意继续」「不同意，停在这里」，结果写「已通过、没有通过、已过期、已撤回」，「批准、拒绝」只留给动作。
  - 没有通过之后有两条路：原样「再问一次」（`retry_goal_step`），或在「修订计划」里改问题、改由谁决定、改等多久，改了哪一项都会重新问。再问时不能附一句说明，要说明就改问题。
  - 别人不同意或到期时，请求人仍收到两条通知（检查点的结果、目标暂停），没有并成一条：前一条说谁答了什么，后一条说目标现在停着，点进去是同一页。
  - 等待加起来超过墙钟预算时，确认框和计划编辑器都写明最长要等多久、会超出上限；编辑器里一键把用时上限加够。算法和内核的提示是同一个函数（`longestApprovalWait`，在 `packages/shared`）。
- **GO19b-1 实际做成的样子**（2027-01-01，与上面有出入的以这里为准；只有共用函数，还没有东西以平台的来源调它，`request_action` 的行为不变）：
  - 函数是 `raiseGovernedRequest`（`packages/kernel/src/application/gates/governed-request.ts`）。返回建了的或回放的请求，或一种不建请求的结论：角色不够、门没授权、门没登记、平台停用、工作区断开了这个门、Operation 没有已发布的定义、是观察类、定义变了、参数带遮蔽标记。
    Worker 或人要的门不在他的范围里时照旧记一行 `denied`（I7），不算拒绝；操作步同样情形是「门没授权」，不写行。
  - 9.2 第 0 步的两种写法选了「核对只对 `handle` 与 `platform`」，人工通道不动。核对函数 `assertIssuingAuthorityHeld` 在 `lockIssuingAuthority` 旁边，查请求人的工作区、用户、主体三把锁；锁的编号登记在 `advisory-lock-namespaces.ts`，治理层不能引用适配层，所以照数字写，由登记表的测试盯着。
  - **参数里有遮蔽标记 `[redacted]` 就不建请求**，只对平台来源：键名、文字中间、任意深度都算，结论里给个数和位置，不给值。Worker 的调用照旧。
    GO19b-2 的推进器把它转成 `paused(needs_decision)` 并点名参数，和 9.2 第 2 步「组装不出参数」同一种停法。遗留 1215 给 Worker 步开的那个例外（同一目标内、上游成功步骤的输出可以带着标记往下传）不适用于操作步的参数：Worker 会读到标记并说明，门只会把它当成值写进去。
  - **调用方自己核的三样**（封存那一样 GO19b-2 移进了函数，见下），函数不管，GO19b-2 要在调它之前、在同一把授权锁下做：请求人此刻能开始工作（`requesterStartAuthority`）、没有评测封存的暂停（`hasActiveSealHold`）、目标不是只读。没有放进函数，是因为 `application/gates` 不能依赖 `application/task`。
  - Handle 通道有一处先后变了：授权锁和步骤锁现在在读授权之前拿。步骤已经结束的调用，409 现在先于这条路上的每一种拒绝（没有授权、门没登记、Operation 没有已发布的定义、平台停用），不只先于「没有授权」。
  - 尝试号 `step_attempt` 没有传：那一列和 I-G11 的约束由 GO19b-2 的迁移加。
- **GO19b-2 第一片实际做成的样子**（2027-01-01，与上面有出入的以这里为准；迁移、共用函数补齐、定义钉住。这一片里推进器还不建平台请求，遇到操作步照旧 `paused(needs_decision)`，到第二片才执行；入口仍关着）：
  - 迁移 goal/0031：`step_runs.action_request_id` 是这次尝试用的请求，只在 `ready → running` 那一次转移里写，之后别的转移不能改它；操作步不带它不能开始，它没跑成（已执行、已核对，或结果不明但核对看到了效果）不能成功。
    记 id 而不按尝试号去找，是因为重试会回放早先那一条：动作已经跑过、只是验收没过时，这次尝试没有自己的请求行。
  - 迁移 governance/0052：`step_attempt`、平台来源的 CHECK 与每次尝试一条的唯一索引。**触发器比 §6 写的多管几样**：插入平台请求时锁住目标和步骤，
    除了请求人、步骤种类和只读，还要目标在 `running`、步骤在 `ready`、尝试号正好是下一次，并且门、Operation 与摘要就是计划条目写的那三样（I-G13 也落到了库里）。
    调用方漏核哪一样，库都不收；凭证席位在 GO19b-1 上以平台来源直接调函数能放行的五种情形，现在有三种在库里就过不去（目标只读、步骤已结束、步骤属于别人的目标），封存的暂停由函数拦，请求人被停用由推进器核。
  - **`actor_runtime` 的取值约束没有一起加**（上面迁移表和它下面那条写的是一起加）：上一个发布版的测试往这一列写过 `worker`、`entry` 这样的值，可逆性探针会拿那一版的整套测试在新结构上跑，
    其中一个文件在准备数据时就失败，这种失败没法在 `reversibility-deltas.json` 里声明。这一片先把自己的测试改成 `pi`，等带着它的版本发出之后再用一个小迁移收紧：先数现有的值，有没料到的就停下并报出来。
    平台来源的行不靠这条约束：约束、触发器都认 `platform` 这个值本身，写别的值就得不到平台那一支。
  - 评测封存的暂停移进了共用函数，只对平台来源，结论是 `agents_paused`：Worker 有 Handle 那一道，平台没有。封存用的是它自己的锁，不是授权锁，所以「封存开始」和「正在建的这一条」之间没有先后保证，和 Worker 的调用一样。
    于是调用方自己核的剩三样：请求人此刻能开始工作、目标不是只读、步骤是这个请求人的目标里开着的那一步（后两样库里也有）。
  - 回放的请求也和钉住的摘要比：不同就是 `definition_changed`，不把按别的定义跑过的动作当成这一步做的。
  - 钉住在 `validatePlan`（提出、确认、修订都走它）：条目没写摘要就写进现在发布的，写了别的就拒绝；门没启用、没有已发布的定义、观察类、平台停用的也拒绝，只读的目标不收操作步。
    修订里原样保留的条目不重查、不重写，门刷新了清单、Operation 下架了都不挡请求人改预算或改别的步骤；改动过的、或者把摘要去掉的，按现在发布的重新钉，是一条新的 StepRun。
    提出之后、确认之前定义变了，确认被拒：请求人看到的那份计划已经不是会跑的那份。
  - 摘要只盖门会执行什么（绑定、参数 schema、结果映射、类别、可逆性；ssh 门加影响面），不盖说明、`auto_approvable` 和别的门的影响面：那些在建请求的那一刻由策略引擎按现状判，调高了影响面的动作会去排审批，不会停在「定义变了」。
  - 规划器可以保留或移除操作步，不能新增或改动（`newOperationStepProblems`，报告和落定两处都查），等 GO19b-4 和两个入口一起放开。
- **GO19b-2 第二片实际做成的样子**（2027-01-01，与上面有出入的以这里为准；推进器执行操作步、预算、修订分类、巡检。三个入口 `propose_goal`、`revise_goal`、规划器仍不收操作步，
  所以这一版里还没有人能让它发生，打开在 GO19b-4）：
  - 每次推进的第一句是请求人的授权锁，在 `lockGoalRun` 之前，不先看这次会不会开始操作步（9.2 第 0 步）。
  - 开始的先后：先问检查点，再开操作步，最后才是 Worker 步。token 用完只挡 Worker 步，剩余额度也只按等着开始的 Worker 步平分（9.9）。
  - 推进器自己核的：条目读得出、验收检查做得了、步骤在当前计划里、目标不是只读（`needs_decision`）、请求人此刻能开始工作（`authority_lost`），都在授权锁下、建请求之前。
    `raiseGovernedRequest` 的结论这样转：角色不够、门没授权是 `authority_lost`，其余（定义变了、平台停用、没有已发布的定义、观察类、门没登记、参数带遮蔽标记、评测封存的暂停）都是 `needs_decision`，文字里点名步骤和原因。都不占尝试、不留请求行。
    评测封存的暂停另记 `writeProbeHoldRefusal`，来源是 `operation_start`。
    工作区所有者断开了系统（C-011）也是 `needs_decision`，不占尝试、不留请求行；断开同时收回授权，所以接回来以后，请求人还要重新拿到授权才继续得了。查过之后、建请求之前才断开的，`requestAction` 在门的锁里抛 `GatekeeperDetachedError`，推进器在同一个 savepoint 里接住，结果一样，不算一次推进失败；断开恰好落在看过门、还没读授权之间的，函数答的是没授权，推进器再看一眼门是不是断开了，写成断开。等审批时断开，那条请求随门一起被拒，步骤是 `failed(action_refused)`。
  - **建了请求就在同一次推进里看它到了哪**（`settleOperation`）：要审批的停在 `waiting(approval)`；策略当场拒绝的直接 `failed(action_refused)`；自动放行的等门执行，门执行完由现有的唤醒消费者把目标置到期。
  - **动作已经跑过、只是验收没过的步骤，重做时不再走共用函数**：直接沿用 `step_runs.action_request_id` 上的那一条，只重新验收，计一次尝试。9.3 写的是「`requestAction` 按身份回放」，结果一样，
    但走共用函数就要再比一次定义、再核一次门，Operation 事后改版或下架会让一件已经做完的事验收不了。请求人能不能开始工作、目标只读、计划里还有没有这一步照旧核。
  - **结果不明**分两种：要做的还是同一个动作（身份相同），`requestAction` 把原来那一条交回来，步骤跟着它 `waiting(reconcile)`，走 9.6；是同一个 Operation 的另一个动作，才抛 `ActionInDoubtError`，
    推进器在 savepoint 里只接这一种和上面说的断开系统，这一种回滚后写一行 `request_action` 被拒的审计（写明是哪条请求结果不明），目标 `paused(awaiting_reconcile)`。别的错（没持有授权锁、库里的守卫）不接，让推进失败。
  - 核对看到效果的动作算跑过；撤回、过期、被拒的不算，步骤不会因为它们成功。
  - 修订的分类比 9.8 多一点：给操作步供绑定的步骤改了，只要那个操作步还没结束就是 `execution_step`，不看供绑定的步骤自己结束没有。当时只看直接的绑定；GO19b-4 第三片起往前追，隔着别的步骤也算（见那一片）。
  - 巡检补 I-G11、I-G12（守卫还在不在；请求不属于它的步骤、和确认的定义不符；一次尝试两条、尝试号还没开始、步骤记的请求不是自己的；这次尝试自己有请求，记的却是早先一条；没跑成却成功了）。动作事后被补偿（`compensated`）不算违规：它确实跑过。
    I-G6 的 `tokens_stop_a_step` 只看 Worker 步；I-G1、I-G9 对正常的操作步不报，有测试。
    并发测试查出 I-G9 一处误报，Worker 步也有：取消的事务先开、后拿到锁时，步骤的结束时间记的是它开始的那一刻，早于这期间别人建的请求，会被当成「步骤结束之后才提的」。取消与取代的结束时间改记真正写下的时刻。取消和修订也改成先撤回请求、再结束步骤：原来两步之间执行器领走的动作，会被当成「取消之后才执行的」。周期对账扫描的「尝试结束了没人收」那一条也只看 Worker 步。
  - **留给 GO19b-4**（入口打开之前都没有人会碰到）：9.1 的提示（`step_action_needs_approval`、`step_action_no_other_approver`、`step_operation_changed`、`approval_unseen_binding`、门与账户的提示、操作步等审批计入 `approval_outlasts_budget`）；
    检查点卡上下游操作步的清单（8.4，要进卡片摘要）；控制台给来源 `platform` 的名字；平台请求的审批卡和结果现在落在请求人的默认对话，要按 `step_run_id` 落到目标所在的对话。
  - 没做：第 16 节最后一条的指标（按步骤种类的开始数与失败分类、步骤审批的耗时）。目标现在没有任何 Prometheus 指标，单给这一种加没有意义，数据都在 `step_runs` 和审计里，RS4 要用时从那里算。
- **GO19b-3 实际做成的样子**（2027-01-01，与上面有出入的以这里为准；从流程生成的计划、发布时钉住、定时任务。**入口没有打开**，和 GO19b-4 一起开：控制台还认不出操作步，不该让人确认这样的计划）：
  - 关着的只有一处：`application/goal/open-procedure-steps.ts`，操作步、审批步都不收。`propose_goal` 的 `fromProcedure`、定时任务、发布时的预检、`find_procedures` 的 `makesGoal` 都从这里得到答案，说的话和以前一样。
    GO19b-4 删掉这个文件，同时放开 `propose_procedure` 的入参（现在仍写不进模板字段）。操作步和审批步一起开，是因为控制台现在对两种步骤说的是同一句「照着做，不能生成目标」，只开一种要改两次。
  - 迁移 worker/0018：`procedures.pinned_operations`，每个操作步一条：第几步、当时的版本号、类别、定义的摘要。只在发布那一次写，写的就是核对步骤引用时读到的那一行；草稿没有，发布后不能再改。
    它不在 `content` 里，也不进草稿摘要：发布人核对过的那份不变。`publish_procedure` 的结果多一个 `operations`，说每个操作步发布时是哪个版本。
  - 没写 `dependsOn` 的步骤等它前面那个计划步，不分种类：检查点后面的 Worker 步等检查点。于是一个 Worker 步从更早的步骤取输入、中间又隔着检查点或操作步时，要自己写明 `dependsOn`，计划检查会说出来。
  - 进不了计划的操作步有两种：这个流程版本没有记下定义（GO19b-3 之前发布的），或者它是观察类。前一种的提示是发布一个新版本。流程自己没有说到计划时照样能发布，供人照着做；说到了才在发布时拒绝。
  - 定义变了，在四处被拒，都说「给流程发布新版本」：提出、确认、建立或恢复定时任务、到点运行。比摘要先于看类别：改成观察类的也说定义变了，因为流程要的本来就不是现在这一个。
  - 「定义」指门收到调用时核对的那些字段（`operationDefinitionDigest`），不含要不要审批、影响半径这类只管审批的字段（ssh 门例外：它拿影响半径当命令的上限，所以算在定义里）。这类字段改了不用给流程发布新版本：操作步开始时按当前的走，收紧马上生效。
    改松也马上生效：已经建好的定时任务不用重新确认，到点时按那一刻的规则判；调成可以自动批准之后，到点的请求就直接放行，没有人再看一次。改松本身要有人发布或刷新 Operation 的治理字段，门自己报来的更松的定义只是草稿。
  - 到点时定义已变，那次运行记 `failed`，原因是新加的 `operation_changed`（迁移 goal/0032），不再并在 `plan_refused` 里：只有发布新版本并让定时任务改用它，之后的运行才会成功，通知要说得出这件事。计划同时还有别的毛病时也记它。
    连续失败到上限照旧自动暂停。Operation 下架、门断开仍是 `plan_refused`。
  - 只读的定时任务引用带操作步的流程，建立时就被拒（`validatePlan` 已有的检查）；带审批步的可以。
  - `makesGoal` 只看流程版本自己的内容，不看 Operation 现在发布的是不是还是那一个：和 Worker 步引用的定义后来下架一样，由提出时的检查说。
  - **留给 GO19b-4**：上面那个文件和 `propose_procedure` 的入参；流程页、定时任务页说「不能生成目标」的几处文字，和内核的两句话（`Procedure step N is an … step`、`the Procedure has no worker step`）一起改，控制台是按原文认它们的；只有操作步的流程现在也算能生成目标，「至少要有一个 Worker」那句要改。
- **GO19b-4 第一片实际做成的样子**（2027-01-02，与上面有出入的以这里为准；打开入口之前先修的几处，入口仍关着）：
  - **没写 `dependsOn` 的步骤等它前面那个计划步，也等它取输入的、排在前面的那几步**（前一步在第一个，其余按绑定的次序，不重复）。上面 GO19b-3 那条「要自己写明 `dependsOn`」不再需要：
    照那时的报错只写上取输入的那一步，默认的「等前一步」就没了，检查点还没人决定，动作就会发起。写了 `dependsOn` 的照写的来，报错里也写明写上就只等写上的。
    取输入的那一步排在后面、不在计划里或就是自己时照旧被拒。以前能生成的计划一字不变；以前因为这条被拒的流程现在有的能生成，只有 Worker 步的流程也一样。
    规则是 `packages/shared` 的一个函数（`procedureDefaultDependsOn`），内核生成计划和控制台显示都用它；流程编辑器的表单在入口打开之前仍只数 Worker 步，因为现在写上等一个检查点会在发布时被拒。
  - 发布时读不出 Operation 定义的流程版本记空列表，不再和「那时还没有记录」混在一起：前一种要先给 Operation 发布一份改好的定义，再给流程发新版本，只发流程的新版本没有用。
  - Operation 定义的摘要写成字面值钉在测试里（http、ssh 各一个）：流程版本存着它，算法一改，所有带操作步的流程都会报「定义变了」。
- **GO19b-4 第二片实际做成的样子**（2027-01-02，与上面有出入的以这里为准；确认之前说清楚动作会不会有人批、检查点后面有什么。入口仍关着，第三片打开）：
  - 提示由发起动作的同一个函数给出：`governed-request.ts` 把「能不能发起、要不要人批」抽成 `judgeRequest`，真正发起和事先预估（`foreseeOperationRequest`）都走它，预估只读、不建请求。
    测试把四种角色乘六类动作的预估和平台随后真做的结果逐个对过。
  - 每个还没开始的操作步恰好一条：起不来的（`step_gate_not_held`、`step_operation_changed`，以及新加的 `step_operation_unavailable`：没有发布、被平台停用、门断开或没登记），或者按现在的规则会怎样
    （`step_action_needs_approval`、`step_action_no_other_approver`，以及新加的 `step_action_unasked`：直接执行、不再问人）。起不来的三种里，后两种在确认时就会被拒，没授权的照旧能确认。
    9.1 和 14 节说的「要等前面的步骤出结果才能确定」没有做：要不要批只看 Operation 和人，不看参数的值；取到的值像密钥时目标会停，不会变成另一种审批。还不知道的值由 `step_action_unasked` 的 `sourceKeys` 说明取自哪几步。
  - `approval_unseen_binding` 只对不再问人的动作说：要审批的动作，审批的人看得到每个参数。让检查点等取值的那一步、会绕成环的时候（那一步自己排在检查点后面），改为建议在两步之间再加一个检查点；
    `movableKeys` 是还能往后挪的检查点。取不到值的动作（`step_binding_unavailable`）不会发起，所以不再说它「要不要人批」。
  - 取值的判断有上限：一次读取里所有步骤共用一份判断，同一个值只取一次，读到的来源产物合计超过 `READ_JUDGED_MAX_CHARS` 之后的不再读，单列一种状态「没有读」（提示里是 `unreadSourceKeys`，卡片上是 `unread`），不当成取得到。
  - 新加 `approval_not_waited_for`（#2064 的内核、凭证席位提的）：点名不管检查点怎么回答都会开始的步骤（`unheldKeys`）。入口关着时发布的流程写不进「等检查点」，流程编辑器也会写出只等取值来源的 `dependsOn`，
    入口一打开就能生成动作和检查点同时开始的计划，所以在确认时说出来。哪些算，分两种：任何计划里，没有步骤等的检查点，和它并排的步骤都算；从流程生成的计划，步骤的先后是作者写的，
    所以排在检查点后面、又没有直接或间接等它的每一步都算，哪怕别的步骤在等它。其他步骤都排在它前面的检查点（最后看一眼）不算；修订过的计划按手写的算。定时任务没有人逐次确认，由第三片在建任务的表单上说。
  - 要审批的动作计入 `approval_outlasts_budget`，每个按一天算，已经在等的按剩下的时间算。
  - 检查点卡片多一段 `following`：这个回答放行的操作步，门、Operation、参数（遮蔽过）、哪些值现在还看不到、执行前还问不问人。排在它后面的都列，直接等它的和隔着别的步骤的都算（后一种写明「前面还有别的步骤」），
    到下一个还没回答的检查点为止：再往后的动作在那一张卡上。读的人不能审批那个门时只给个数，不说是什么，也写明执行前还问不问人这里不说（8.4）。一张卡上所有动作的参数合计超过 32,000 字时，超出的动作只给开头（`paramsCutShort`）。
    卡片摘要包含这一段，所以内容变了要重新看过才能答；卡片放不下的参数，摘要按完整的那一份（遮蔽过的）算，截掉的部分变了也要重新看。检查点不在等了就是 `null`。门的名字不进摘要：改名不算内容变了。
  - 平台发起的动作，审批消息和结果落在目标所在的对话，不再落在请求人的默认对话；「我发起的」里也带上来源。
  - 控制台：确认卡汇总一句「计划里有 N 个动作：…」，不再问人的那条最醒目；检查点卡片底部那句话按后面实际的动作写。「这个版本的平台不执行动作步」的几处文字去掉了，计划编辑器还装不下操作步，到第三片打开。
- **GO19b-4 第三片实际做成的样子**（2027-01-02，与上面有出入的以这里为准；写出来的计划打开入口，计划编辑器跟上。从流程生成的计划到最后一片再开）：
  - 打开的是三处：`propose_goal`、`revise_goal` 的入参收操作步，规划器的报告可以新增、改动和去掉它。规划器这样改一律是大修订，`apply_minor` 下也等请求人。
    规划器没有 Operation 清单（它的 Handle 不带门），所以新写或改动的操作步只能用在执行的那版计划里已经有的门和 Operation：规则里写明，内核在收报告和这一轮落定时各查一次，别的退回（`foreignOperationProblems`）。
    给动作供值的步骤改了也是大修订，这时按值的来路往前追：经过的步骤取了谁的输出、读了谁的文件都算。只是排在它前面、没有供值的，不算。
  - 写的人可以不写摘要，内核取现在发布的定义；写了就必须是现在发布的那一份。**操作步整步是一次调用**：原样带回的不动、保留进度和摘要；改了任何一处（前置步骤、尝试次数也算）就是一个新的动作，前一个执行过也会再执行一次。
  - 计划编辑器里：加一个动作（门、已发布的执行类动作、参数逐个填），改参数、门、动作、前置步骤、尝试次数，移除。做完的动作只能移除。执行过或可能执行过的动作，改动前、确认时都写明会再执行一次。
    已发起还没执行的，由人选撤回（默认）或照常审批和执行；选了后者又保留这一步的，写明两个都批准会执行两次。正在执行的没有可选的，写明会执行完、结果只记录。
    目标暂停时「继续」的确认框也列出这一版还要执行的动作，和确认卡、接受规划器修订时同一份说法。
    动作改了而步骤自己的验收、结果不明时的核对没改（表单上改不了），写明核对的可能还是原来的目标。
    从前面步骤取值的参数写明取自哪一步、不用填；绑定只能去掉（改为自己填），不能在表单上新加：这要能选出那一步输出里的字段，等有人需要再做，在对话里让智能体改得了。
  - **定义换过的恢复，和第 11 节说的有一处不同**：确认卡写明「换成这个动作后来发布的定义」，不逐项列出新旧定义的差别。内核只存摘要，旧的那份不一定还读得到；表单按现在的定义列参数，缺的必填项会拦住提交。
    换没换由人自己勾：页面读到以后才换的，提交被拒，报错落在这一步上，同样给出那个勾。
  - 步骤改动的说明逐个参数写出前后的值（名字像密钥的遮住），确认卡和规划器的提议都用它。
- **GO19b-4 最后一片实际做成的样子**（2027-01-02，与上面有出入的以这里为准；从流程生成的计划打开入口，到这里操作步与检查点的入口都开了）：
  - `open-procedure-steps.ts` 删掉，`propose_procedure` 收操作步和检查点的模板字段。能不能生成目标只看流程版本自己：至少有一个 Worker 步或会执行的操作步；只有检查点和核对步的照着做。
    只查看的操作步、发布时没有记下定义的版本（这一版之前发布的）也只能照着做，流程页逐条写明原因；后一种再发布一次就行。
  - 流程编辑器里，绑定了取值的参数不再给空框，写明下面绑定了；写定和绑定都有时说清要去掉哪一个。
  - `list_procedures` 的已发布行带 `operations`：每个操作步发布时用的定义版本、是不是会执行；摘要不出内核。
  - 审批卡写明计划那一头的事（`fromGoalStep.planned`）：请求人最早在什么时候确认过含这一步的计划，并写明确认计划不等于批准这个动作；定时任务的运行、平台自己采用的修订没有人确认过，就照实说。定时运行停下来、请求人自己修订过的，从那一版起算确认过。
    取自前面步骤的参数逐个标出来：计划里没有写这个值。
  - 目标页上动作没执行成的四种情形分开写：没有获批、没人及时审批、审批规则不允许、门拒绝执行，各带下一步。看的是这一步最近一条没跑成的动作请求，步骤自己的分类（`action_refused`）不变。
  - 定时任务的表单、它自己的页面、智能体提议的卡片和确认框都写明每次运行会动手的步骤，要不要审批按到点时的规则，以及不等检查点的步骤；用什么启动参数也写出来，太长的省掉中间一段、能展开看全。
    流程还在读、读不到、用的已经不是最新发布的版本，这三种情形看不到它会做什么，都照实说，不留空白。改一个仍用旧版本流程的定时任务时，勾上改用最新版本才按它列。
  - 「继续」里重试一个操作步：写明会再次提出哪个动作；动作已经执行过的，只重新核对，不再执行。
  - 入口智能体的提示词：`makesGoal` 为假才照着做；从流程生成的目标里，操作步由平台执行，检查点问它写明的人、没写就问用户；提议带操作步的定时任务时说清每次运行都会执行这些动作。真实模型那一轮跟发版回归一起跑。
- **真要退到更早的版本时的预检**（列全，不只是未结束的目标）：所有计划里含新步骤种类的目标（未结束、已结束、等确认的）；引用含新步骤流程的定时任务（先停用）；
  已批准或在排队的平台请求（先取消它们的目标，让请求同事务撤回）。并写明回滚期间那些已结束的目标页打不开，升级回来恢复。演练要覆盖「带一个等审批的操作步时回滚」。

## 13. 契约与能力

| 能力 | 通道 | 说明 |
|------|------|------|
| `propose_goal`、`revise_goal`、`propose_procedure`、`publish_procedure` | 现有 | 计划与流程的步骤 schema 扩展；`publish_procedure` 的结果里带上每个操作步钉住的定义版本号 |
| `list_step_approvals` | 人工 | 等我决定的、我作为请求人提出的、我决定过的（审批人要能回看自己决定过什么） |
| `get_step_approval` | 人工 | 8.4 的投影；无权读的一律 404，不区分「不存在」与「不是你的」 |
| `decide_step_approval` | 人工 | 最低角色成员（8.3）。`approve` 或 `reject`（拒绝必须带理由），带他看到的卡片内容摘要。409：已决定、已撤回、已到期、步骤不在当前计划、卡片内容已变；403：无权或 `requesterMayDecide` 为假的请求人 |

Handle 通道**没有**新增能力。入口智能体经现有的 `get_goal` 看得到步骤在等谁，决定不了。`get_goal` 的步骤里带上种类、操作步的请求 id、审批步的 StepApproval 摘要。

## 14. 控制台

按「后端能力与控制台同步交付」的规则，下面每一项随对应的后端 PR 一起出，过 UX 席位验收（1440 与 390、浅色深色、一个出错或空态）。
本节已按 UX 席位 2026-12-22 对本方案的意见改过（PR #1866 的评论）。

**用词**：对用户，审批步叫「**检查点**」，按钮是「同意继续」与「不同意，停在这里」；「批准」只留给动作，「放行」在审计里已指「动作已放行」，不用。
不叫「流程审批」：「流程」在控制台里专指 Procedure，而手写的计划也能有检查点。检查点的卡上固定一句：「同意只让计划往下走，不批准任何动作。后面的『<下游操作步的动作名>』执行时还要单独审批。」
后半句按实际的下游操作步写，没有要审批的下游动作就不写。

1. **流程编辑与流程页**：操作步选门、选已发布的执行类 Operation（观察类列出但不可选，写明原因），参数按 `params_schema` 出表单，绑定用选择器；
   检查点填问什么、选谁决定（「请求人本人」或「能在某个门上审批的人」加选门）、等多久（选项：1 小时、24 小时、3 天、7 天或自定义，不让人填秒数）。
   选了门之后显示现在有谁能决定；列成员要操作员及以上，成员编辑自己的计划时只显示人数或角色，不发会被拒的读。
   编辑检查点时写明「审批人看不到前面步骤的结果，要他判断的内容请写进问题里」（8.4）。发布后显示每个操作步钉住的定义版本与影响半径。
   「照着做，不能生成目标」的文案只留给 GO19 之前发布的版本和含观察类 Operation 的流程。
2. **确认卡**（提出目标、修订、定时任务激活）：每一步写明种类。操作步显示门、Operation、影响半径、参数与绑定来源，以及按现在的规则的预估。预估写依据，不写「不是承诺」：
   - 要等的：「按现在的规则，执行到这一步会停下来等审批，能批的人：…」；
   - 不等的：「按现在的规则，执行到这一步会直接执行，不再问人。」这一种要比上一种**更醒目**，因为它等于告诉人点确认之后不会再有人拦；
   - 定不下来的：「要等前面的步骤出结果才能确定」。
   影响范围里汇总一句，例如「3 个动作：1 个直接执行，2 个会再等审批」。检查点显示问什么、谁决定、请求人自己能不能决定、等多久、审批人会看到什么。
   9.1 的提示逐条显示并带下一步；准入拒绝的不能确认。
3. **目标页**：三种步骤一眼分得开；操作步链接到它的动作请求，请求人自己能批时在这一步上就能批，不用换页面；检查点显示在等谁、何时到期、谁在何时决定、不同意的理由。
   **由请求人决定的检查点在目标页上直接决定**（成员打不开「待我审批」页，那一页要操作员及以上）。`not_approved` 的步骤给请求人「再问一次」，与改计划、结束并列；
   再问时可以附一句说明，新卡带上次是谁、因为什么没同意。动作没执行成的几种要分开写：没人处理到过期、被人拒绝、被策略拒绝、门拒绝，不能都显示成「被拒绝」（它们在步骤上同属 `action_refused`，区分读请求行）。
   定义变了而停下时（第 11 节）按角色写下一步：自己修订计划，或请构建者发布流程的新版本。
4. **待我审批**：检查点照这一页现有的做法另开一个标签页，不混在动作列表里；铃铛与「今天」可以合并计数，每条写明种类，由请求人决定的指到目标页。
   卡片内容是 8.4 的投影，写出请求人是谁；连接账户模式的门加一行「执行时用请求人（名字）在这个门上的账户，不用你的账户」。
   不是请求人也不是所有者的审批人，卡上没有通向目标页的死链接。决定过的能在历史里看到。
   操作步的动作审批卡写明「请求人在某时确认过这个计划」，并标出确认时还不知道、现在才定下来的参数，让第二次问不像重复劳动（F3 的条件）。
5. **通知**：有人要决定时通知有权决定的人；决定或到期后通知请求人。
6. **定时任务表单**：带检查点的流程给出「等待期间下一次到点会被跳过」和 `approval_outlasts_budget` 的提示（带一键改值）；只读定时任务不能选带操作步的流程，写明原因。
7. **审计页**：新动作名有中文文案。

## 15. 审计与可解释

- StepRun 的每次转移照现有格式写审计与 `StepRunUpdated`，载荷带步骤种类与实际的来源：推进器做的写 `by: 'advancer'`；审批步由决定函数转移时，做的人是决定者，写决定者而不是推进器。
- 平台发起的请求走 `requestAction` 的同一套审计，载荷带 `actorRuntime: 'platform'`、`stepRunId`、`stepAttempt`；策略决定记录照旧必有（I7）。
- StepApproval 的建立、批准、拒绝、到期、撤回各一条审计；批准与拒绝另写一条 Decision 并挂 `decision_subjects`，带决定者、理由、他回传的卡片内容摘要（决定时与现算的核对过，所以它证明的是他看到并决定的那一张）。
- 修订移除或绕开审批步，在修订的审计载荷里点名。
- 「这个动作为什么执行了」能从库里答出来：ActionRequest → 策略决定记录（或动作审批的 Decision）→ StepRun（种类、尝试号）→ PlanRevision（谁提的、谁接受的、钉住的定义）
  → GoalRun（请求人、来自哪个定时任务或对话）→ 上游审批步的 Decision（如有）。

## 16. 可观测与故障恢复

- 周期对账扫描：`waiting(approval)` 而请求已终结这一种，现有扫描已经覆盖（内核席位核过），操作步不用另加；要加的是审批步那一种：`waiting(step_approval)` 而审批已到期（含目标暂停时），扫描只把目标置到期，转移由推进做（9.4）。丢一个事件最多晚一个扫描周期。
- 不变量巡检（`goal-invariant-checks.ts`）补 I-G10–I-G12、I-G15 的计数查询。现有的两条判断要**按步骤种类和请求来源分开**，不是加一路：内核席位造了一个等审批的操作步和一条平台发起的请求跑现有检查，
  I-G1 `attempts` 报它（`attempt_count` 是 1，Task 是 0；审批步同样会报），I-G9 `step-mismatch` 也报它（请求有步骤，却没有 Worker 的 Task）。I-G6 数步骤的那一处随 9.9 一起改。
- 排水器的「队头待审批挡住同门同目标实例的后续请求」对平台发起的请求同样成立（GO12 的排队规则不变）。一个等审批的操作步会挡住别人对同一实例的写，这是既有行为，目标页与审批卡要写明在等它。
- 指标：按步骤种类的开始数与失败分类、步骤审批的决定耗时与到期比例。后者正是 RS4 的「人工门度量」要的数。

## 17. 验证

每条不变量至少一个带数据库的集成测试，测试名里写编号。除此之外：

| 类别 | 要有的用例 |
|------|-----------|
| I-G9 回归 | 现有 I-G9 测试全过；新增：带待审批请求的操作步被取消、被修订移除，请求同事务撤回且之后批准不了；已 `executing` 的等到终结；未决的 StepApproval 同事务撤回，之后决定 409 |
| 授权 | 请求人对门的授权在确认之后、开始之前被收回，`authority_lost`，没有请求行；请求人被停用同理；`high` 操作步请求人自批被拒，所有者身份的请求人也被拒；带审批步在前也一样（I-G14） |
| 共用函数 | 重构前后 `request_action` 的全部现有测试不改一行通过；同一组输入下 Worker 发起与平台发起得到相同的结论（表驱动，覆盖 R-37、MCP 信任、`autoApproveLow`、参数带疑似凭据、角色不够、平台禁用的 Operation、AgentPolicy 的上限、AgentProfile 排除的门、没有 Grant 的所有者、被暂停的请求人）；并发：请求人在读授权与写请求之间被停用，停用要等这次开始提交之后才成；评测封存的暂停生效时平台发起不建请求并记拒绝 |
| 幂等 | 重复推进、提交前崩溃、`not_delivered` 重试、已执行后点名重做（回放旧行、不执行第二次、只重新验收）、结果不明时再发起（接住错误转成等待，不回滚推进） |
| 钉住 | 定义在确认后被重新发布，步骤不开始、不占尝试；共用函数的两次读之间发布新版本，不建请求（同一行比较）；流程版本的钉住值随计划传递；定时任务到点时定义已变，那次运行失败并通知 |
| 审批步 | 状态守卫下的两次转移（`ready → running → waiting`）在同一事务里通过；目标暂停时到期：扫描置到期、推进来转移，过期后决定 409；决定后目标在同一事务里被置到期；两种审批人各自的有权与无权；成员角色、持有门授权但角色不够的人读不到也决定不了；投影不带审批人没有范围的门上的参数；回传的卡片摘要与现算不同时 409；Decision 只对有权的人可见；`requesterMayDecide` 两个取值；Handle 通道调不到（能力登记守卫）；服务主体不能决定；到期；暂停期间决定被记录但没有步骤开始；被拒后规划器不开轮 |
| 修订 | 新增操作步、增删改审批步、改掉对审批步的依赖，都判大修订，自主轮不采纳；门清单刷新后，带一个已成功或在等审批的操作步的计划只加预算的修订能过（原样保留的条目不查摘要）；只重钉一步时别的条目不动；修订一个动作已执行过的操作步会再执行一次，确认卡点名 |
| 巡检 | 正常的等审批操作步、等决定的审批步，I-G1、I-G9、I-G6 都不报；造出违规（平台来源的行没有步骤、非 `worker` 步有 Task）时各自报出 |
| 预算 | 步骤数按 `attempt_count` 之和，对只有 Worker 步的目标与改之前相等；token 用完时操作步与审批步照常开始；等人耗尽墙钟后用同一计划加预算的修订恢复，在等的审批不受影响 |
| 只读 | 只读运行的计划带操作步被拒；只读定时任务引用这样的流程激活被拒 |
| 守卫 | 非 `worker` 步建 Task 被数据库拒绝；`actor_runtime = 'platform'` 而没有步骤的行写不进去；转移表与数据库守卫逐边对比（现有做法） |
| 端到端 | 路线图的验收：一个「Worker 步 → 审批步 → 操作步 → verify」的流程，从 `fromProcedure` 生成计划并跑到 `achieved`，全程没有为操作步起容器；web-e2e 旅程覆盖确认卡、待我处理、目标页 |
| staging | 接着现有的目标场景（到 S16，它是交付物声明）往后编：S17 审批步通过后操作步执行并验收；S18 操作步等审批时取消；S19 操作步结果不明走核对；S20 带等审批的操作步时升级与回滚。假模型即可，不占付费额度 |

## 18. 任务拆分（2026-12-23 起按表里的顺序做）

| 任务 | 内容 | 风险级（预估） |
|------|------|--------------|
| GO19-0 | 契约：shared 的计划与流程 schema、枚举、StepApproval 转移表、线上类型；`get_goal` 与巡检认得新种类；不带行为、不产生新种类。它单独发一版，作为之后的回滚底线（第 12 节） | R2 |
| GO19b-1 | 共用的受治理请求函数（纯重构） | R3，凭据与内核席位 |
| GO19a-1 | 审批步的内核：迁移、推进器分支、决定能力、通知、修订分类、巡检 | R2 |
| GO19a-2 | 审批步的控制台 | UX |
| GO19b-2 | 操作步的内核：迁移、推进器分支、钉住、预算计数、巡检 | R3 |
| GO19b-3 | 流程模板字段、发布时钉住、`fromProcedure` 放开、定时任务的检查 | R2 |
| GO19b-4 | 操作步的控制台 | UX |
| GO19-p | 入口与规划器提示词、prompt-contract、一轮真实模型回归（提示词已随 GO19b-4 改好，只剩真实模型那一轮） | pi 席位 |
| GO19-v | 端到端旅程、主机验收与 staging 的目标场景、回滚演练、主机升级说明 | 主机与 CI 席位 |

a 与 b 互不依赖；只做 a 也有独立价值（带检查点的只读流程），只做 b 也有（不起容器的确定调用）。路线图的验收要两者都在。

## 19. 本文定下、可以撤回的默认

| # | 默认 | 理由 |
|---|------|------|
| D1 | 步骤审批默认 24 小时到期，可设 5 分钟到 7 天 | 与动作审批同一个数，少一个要记的时限 |
| D2 | 拒绝步骤审批必须写理由，批准可不写 | 请求人要知道为什么停了 |
| D3 | 暂停期间可以记录决定，但不开始任何步骤；到期不因暂停顺延 | 比「暂停即作废、恢复再问」少一套机制，也不会让被叫停的目标动起来 |
| D4 | `not_approved` 之后不开规划轮，推进器不重问 | 人说了不，平台不绕路 |
| D5 | 操作步的自动重试只对「没到门」，默认 3 次 | 沿用 Worker 步的规则与数 |
| D6 | 审批步的等待不复用目标暂停 | 4.2 的三条理由 |
| D7 | 新的等待原因叫 `step_approval`，失败分类叫 `not_approved`，来源叫 `platform` | 不与 `approval`（动作）、`needs_decision`（目标暂停）撞义 |
| D8 | 规划器可以写这两种步骤，但一律大修订 | 复用现有的大小判定，不另加一条拒绝规则 |
| D9 | 不是请求人或所有者的审批人只看 8.4 的最小投影 | 不借机扩大目标的可见范围 |
| D10 | 控制台对用户叫「检查点」，文档与代码仍叫审批步、步骤审批，种类值仍是 `approval` | Procedure 的步骤种类 `approval` 是现有词，不改；对用户要和动作的「批准」分开（UX 席位） |
| D11 | `decide_step_approval` 最低角色是成员 | 成员能提出目标，缺省的检查点他必须能自己决定 |

## 20. 分叉与决定

**协调线程 2026-12-22 定：F1–F7 都按推荐项，可撤回。** 席位评审若推翻了某条的依据，改这张表并告知协调线程。F1 与 F3 会改变对「审批」的预期，由协调线程告知维护者。

| # | 问题 | 选项 | 定下的选项与理由 |
|---|------|------|-----------|
| F1 | 审批步保证什么 | a. 流程检查点：请求人可以不用这个流程，也可以修订拿掉它（留痕、大修订）；强制控制放在策略上。b. 从流程生成的计划里审批步被锁住，修订不能动 | **a**。b 单独做是假的保证：请求人照样能手写一个没有审批步的计划去调同一个 Operation，真正拦得住的只有策略。要「只能经这个流程」，得给 Operation 的策略加一个「受控流程」的概念，那是另一项设计，等第一个外部企业部署提出再做 |
| F2 | 第一版的审批人有哪几种 | a. 只有请求人。b. 请求人 + 能在某个门上审批的人。c. 再加「只要所有者」「按角色」「按人指定」 | **b**。两种都落在已有的授权关系上，一个谓词就能判；a 做不出「第二个人」，c 里的后两种要新的授权关系 |
| F3 | 确认计划算不算批准其中的操作步 | a. 不算，执行时照常过策略与动作审批。b. 算，确认过的操作步免审 | **a**。b 是一条新的批准路径，碰底线二、I-T3、I-T4。代价是多问一次，确认卡上用 `step_action_needs_approval` 提前说清楚。想少问，是委托边界（E5）的题目 |
| F4 | 操作步要不要钉住 Operation 的定义 | a. 钉摘要，变了就停等人。b. 只钉名字，执行时用当时已发布的定义，靠每次请求的策略把关 | **a**。b 在治理上并不比 Worker 调用更松（策略照过，「始终允许」也绑定义），但操作步是人确认过的一次确定调用，参数的含义随定义变；无人值守的定时运行尤其不该静默换定义。摩擦见第 11 节，放宽的方向已留好 |
| F5 | 第一版的操作步含不含观察类 Operation | a. 不含，只做执行类。b. 含 | **a**。观察不经 ActionRequest，是另一条路径；b 多出约三成工作量，而且要先定 F6。后果是今天沉淀出来、带观察类操作步的流程在第一版仍生成不了计划，提示改成 Worker 步或验收检查 |
| F6 | 操作步的结果能不能给下游步骤绑定 | a. 第一版不能。b. 能，过脱敏与大小上限 | **a**。执行类动作的返回很少被下游需要；需要时后面跟一个 Worker 步或一条观察检查。b 与 F5 的 b 一起，在接静态 workflow 之前再定 |
| F7 | ActionType 与 Operation 两套治理字段 | 见第 21 节 | **降为声明性并加守卫**。守卫不属于 GO19，本方案合入后由协调线程另开代码线程做 |

随决定一起要求写明、已写进正文的三句：删掉或绕过审批步不会让任何本来要审批的操作免批（第 1 节第 5 条、I-G14）；审批步的通过不能替代高影响操作的自批限制（8.2）；定义变了停下之后怎么恢复（第 11 节）。

## 21. ActionType 与 Operation 的治理字段（`dev-loop/an1-3` 清单第 3 条）

**核对到的现状**（已核实）：

- `ActionTypeDefinition`（本体 YAML 的 `actionTypes`）有 `mode`、`blastRadius`、`reversibility`、`autoApprovable`、`awaitDecision`、`requesterCanApprove`。
- 策略、审批、执行只读 Operation 上的字段（设计 §5.4 I8 已按现状改过）。读 `ActionTypeDefinition` 的只有本体装载、命名空间检查（I-P1）、变更计划分类与控制台的本体视图。
- **仓库里没有任何本体或能力包声明过 `actionTypes`**（检索 `ontology/`、`packs/`；`ops-assets-v1.yaml` 的头注释写明是有意不声明：动作归门的接口清单管）。
- **Operation 上没有指向 ActionType 的字段**（`OPERATION_FIELD_RULES` 列全了 Operation 的键，里面没有）。也就是说两者之间今天不存在映射关系。
- `requesterCanApprove` 在 ActionType 上有，在 Operation 上没有；实际生效的是工作区策略行与影响半径的默认值。

**判断**：清单里的两个选项，「发布 Operation 时核对它与所映射 ActionType 一致」今天做不了，因为没有「所映射」。先造映射再核对，是为一个没有消费者的抽象加机制。
而「两边写得不一样时系统不报错」这个风险，今天的实际大小是零条数据。

**建议**（F7；协调线程 2026-12-22 已采纳第 1、2、3 条，第 2 条的守卫另开代码线程做）：

1. **定下来**：ActionType 上的治理字段是声明性的，不参与任何策略、审批、执行判断；治理以 Operation 为准。设计 §5.9 已经这样写了「现状的规则」，把「挂起的设计决定」那半句改成已定。
2. **加守卫**（P3，一个小 PR）：`governance/policy`、`governance/approval`、`application/gates`、`request-action-handler.ts`、`action-executor.ts` 不得引用 `ActionTypeDefinition`。
   用 `ci:guards` 的一条检索做：这个类型来自 shared 包，dependency-cruiser 看不出来（凭据席位核实：这些路径今天没有引用本体模块，也没有读它）。
   这样「有人哪天顺手从 ActionType 读了个 `autoApprovable`」会在 CI 被拦，而不是靠评审记得。
   **已做**：`scripts/guards/action-type-declarative.mjs`。范围比上面列的宽一点（整个 `governance/`，另加 `action-request-drain-consumer.ts`，以及写工作区规则的 `gateway/handlers.ts`）；按语法树查标识符与字符串，注释不算，里面带 ActionType 条目的本体读函数与类型一并拦。
3. **不删字段**：schema 是 strict 的，线上契约快照里有它，已有工作区发布的本体版本里可能有人写过，删掉是破坏性变更，换不来什么。
4. **留下目标形态与触发条件**，免得以后重新推一遍：当出现下面任一消费者时再做映射。那时 Operation 加一个可选的 `action_type` 引用；语义是**下限**：
   ActionType 声明这一类动作至少要多严，Operation 只能同样或更严（方向用现成的 `OPERATION_FIELD_RULES` 的序），在 Operation 发布与本体发布两处核对；执行路径仍然只读 Operation。
   - 触发 a：要写跨门的策略规则（例如「所有重启类动作都要第二个人批」）。
   - 触发 b：流程要进能力包。今天流程的操作步引用的是门**实例**的 id，换一个工作区就失效；要可移植就需要一个不依赖实例的动作名，ActionType 正是这个位置。

**与 GO19 的关系**：没有依赖。操作步引用的是 Operation，钉的是 Operation 的定义。触发 b 是 GO19b 带出来的一个已知限制：带操作步的流程不可移植，第一版接受。

**与原定时间的关系**：这一条原定 RS1 复盘时定。上面的建议不需要 RS1 的数据，协调线程已于 2026-12-22 提前定下。

## 22. 开放问题

1. 主机上现有的已发布流程里，有多少带操作步或审批步、其中多少是观察类 Operation。这决定 F5 的实际代价，只能在主机上数（只读查询，放进 12-26 之后某次窗口的清单即可，不急）。
2. 审批卡上的门侧模拟：Worker 发起且不等决定的请求，由 `request_action` 在提交之后调 `simulateForApprovalCard` 向门要一次模拟结果（已核实，`request-action-handler.ts`）。平台发起的请求没有这个调用方：是由推进的提交后阶段去要，还是让审批卡在打开时按需要，待实现时对照控制台审批卡读模拟结果的路径再定。不管哪种，都不在推进事务里调门。
3. （已答，UX 席位 2026-12-22）`gate` 种类的审批人与「连接账户」模式的门：卡上写一行「执行时用请求人（名字）在这个门上的账户，不用你的账户」，已写进第 14 节。
4. （已答，UX 席位 2026-12-22）没有第二个有权的人时：提出计划时就说清，规则写进了 9.1（`step_action_no_other_approver`、带下一步的 `step_approval_no_approver`）。

## 23. 核实记录（2026-12-22）

读过的代码与迁移（`main` `59320b7`）：`packages/shared/src/procedure.ts`、`goal-plan.ts`、`transitions.ts`、`enums.ts`（目标、步骤、通知相关段）、`ontology-definition.ts`；
`packages/kernel/src/application/goal/` 的 `from-procedure.ts`、`advance.ts` 与 `advancer.ts` 的模块注释、`disposition.ts`、`plan.ts` 模块注释、`revise.ts` 模块注释、
`revision-class.ts`、`reported.ts`、`views.ts`、`platform-observation.ts` 模块注释；`application/gateway/request-action-handler.ts`（模块注释、`runGovernedRequest`、`requestActionHandler`）、
`action-executor.ts` 头部；`application/task/goal-step.ts`、`step-attempt.ts`、`planning-task.ts` 的相关段；`governance/approval/` 的 `request-action.ts` 模块注释、`decide.ts`、`routing.ts`、
`reads.ts`、`step-actions.ts`、`execution.ts` 的过期段；`governance/policy/engine.ts` 模块注释；`governance/gatekeepers/governance-fields.ts`、`manifest.ts` 的 `OperationRecord`；
`application/change-plan/classify.ts` 的 ActionType 段；`migrations/goal/0001`、`governance/0003`、`0022`；`packages/web/src/lib/procedure-template.ts`、`trigger-form.ts` 的相关行；
`ontology/`、`packs/` 的检索。

作者没有做的：没有起数据库或跑测试；没有读 `advance.ts` 阶段 A–V 的实现体（只读了模块注释与类型）；没有核对 `tasks` 表上现有触发器的写法。

评审补上的（2026-12-22，PR #1866 的评论，裁定行都是通过）：

- **内核席位**对照推进器、修订、审批、巡检的实现体读了全文：现状表 22 条与 `main` 一致，原来标「按检索」的三条也核过；在临时 Postgres 上跑了状态守卫对「一次写」的拒绝、`requestAction` 的回放、
  现有巡检对操作步的误报、现在的代码读带 `kind` 的计划时的行为，并把授权锁加在推进事务第一句跑了推进器的 129 条集成测试。7.2、7.3、9.1、9.2 第 0 步、9.3、9.5、9.9、第 12、16 节据此改过。
- **凭据席位**对照授权、审批、步骤尝试的代码读了全文，在临时库上按最初的 9.2 写了一个「平台发起」跑过，找出比 Worker 发起松的四处；9.2、8.3、8.4、I-G11、I-G13、I-G15 据此改过。
- **UX 席位**对照现有的「待我审批」页、铃铛、确认弹层与能力注册表看了控制台部分；第 14 节、4.2、8.2、8.3、9.1 据此改过。

三个席位都没有跑容器或主机；控制台没有页面可看。文中所有「建议」的列名、能力名、提示代码都是提议，实现时可以改名，改名要回写本文。
