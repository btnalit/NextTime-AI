# 事后反证最小版（RS3 默认方案，2026-12-23）

> 带日期的方案，不是现状。RS3 是「收敛与真实信号」阶段出口 ③ 的一半（`global-roadmap-2026-10-16.md` §6），排在目标内核车道 A4
> （`plan-2026-12-23.md` 5.1），实现由之后的作者线程接手；本文只写设计，供评审席位与协调线程看。
> 第 2 节是对照 `main` 提交 `8a85140` 读代码核实过的现状（没有起数据库跑）；第 3 节起写的东西在对应 PR 合入之前都不存在。
> 路线图已经定了的不重开：结果不动、另记反证（维护者 2026-11-17 ②）；第一版只接受请求人本人；不做「目标结束后平台按原判定式复查」。
> 第 9 节是本文自己定下、可以撤回的默认值，没有需要维护者定的分叉。

## 1. 结论

1. **新增一个实体：事后反证（GoalRefutation）。** 它是请求人在目标结束之后说的一句话：「这个记成达成的目标，实际没达成」。它指向 GoalRun，
   不改 GoalRun 的任何一列。目标页上原来的结论（达成、依据、完成时的判定）照旧显示，旁边多一条反证。
2. **谁能标**：只有请求人本人，经人工通道。工作区所有者不能替别人标，任何 Handle（入口智能体、Worker、规划器、评审员）都拿不到这个能力。
3. **能撤回**：请求人本人可以撤回自己的反证，撤回是在同一行上盖一次章（谁、什么时候、可选说明），不删行、不改原文。撤回后可以再标，是新的一行。
4. **读的时候穿过它**：有未撤回反证的目标，在先例里是 `negative`，在达成率里按「请求人说没达成」计，并单列一个「事后反证」数。
   要改的读取点一共 5 处查询（第 5 节），其余读取显示原结论。新增一条守卫，之后谁再读目标结果都要先归类。
5. **带一条迁移**：一张新表、一个守卫触发器、一个唯一索引。不动已有表，不回填；老版本内核不认识这张表也照常跑。
6. **切三个 PR**：内核（记录、两个能力、先例）→ 内核（统计、守卫、提示词、staging 场景）→ 控制台。前两个进同一个版本。
7. **遗留 1149**（验收期间有人手工修好，没修成的目标也记了达成）先由它兜住：请求人标反证时选原因「结果是对的，但不是这次做成的」。
   平台自己发现这种情况的机制不在本文范围。

## 2. 现状（已核实，`main` `8a85140`）

- **目标结果**：`goal_runs.outcome`（列里只有 `achieved` / `not_achieved`；`reported` 不入列，是「已完成、结果为空」由 `goalOutcome()` 读出来的，goal/0023）加 `outcome_basis`（`verified_by_check`、`requester`、
  `reviewer_assessed`）加 `outcome_decision_id`，由 I-G5 的数据库守卫看住，`completed` 是终态。请求人的话记成一条 Decision
  （`application/goal/acceptance.ts` 的 `writeOutcomeDecision`）。只有请求人能给结果：`lockRequesterRun` 比的是 `on_behalf_of`。
- **先例**：读的时候现算，不落库。极性只有一个函数 `goalPrecedentPolarity`（`shared/src/goal-precedents.ts`），三处调用：
  `precedentRecord`（`find_goal_precedents` 与规划器输入）、`readRecentGoalPrecedents`（入口上下文）、`readCitedPrecedents`（修订上引用的先例）。
  修订引用先例时不存极性，每次读都重算。
- **统计**：`tallyOutcomesByBasis`（`shared/src/outcome-basis.ts`）是唯一的计数规则，`primary`（请求人的话、平台检查）才进达成率。
  目标的结果从两处查询进入统计：`application/task/stats-read.ts` 的 `readSubjectOutcomes`（Skill 统计、Worker 定义统计、`find_workers` 的提示、
  组合候选都走它），和 `application/task/procedure-stats.ts` 的 `readGoalsMadeFrom`（流程统计、`find_procedures` 的提示、失败分组）。
  一步自己声明了验收检查时，那一步的 Task 按步骤自己的检查算，不看目标的结果。
- **先例已有的更正机制**：对话一轮和 Task 的结果可以由原给出者更正一次（`turn_outcomes`、`tasks.outcome_*`，task/0006，带修订号的受守卫 UPDATE）。
  目标的结果没有任何事后更正的入口。
- **RS1 第一轮的抽查结果**现在只记在样本文档里，平台里没有地方记（`plan-2026-12-23.md` A4）。样本 3 是一个例子：评审满分、请求人确认，事后抽查发现报告把已经停止的报错写成了现在的问题。

## 3. 领域模型

### 3.1 概念与关系

| 概念 | 是什么 | 不是什么 |
|---|---|---|
| 目标结果（GoalOutcome，已有） | 目标结束时平台记下的结论和它的依据。历史事实，永不改 | 不是「现在怎么看这个目标」 |
| 事后反证（GoalRefutation，新增） | 请求人在目标结束后对这个结论的否定，带原因分类、理由、给出者、时间 | 不是新的结论，不是 Decision（Decision 是结果的依据，I-G5），不是 Fact |
| 读出的结果（投影，不落库） | 结论加上未撤回的反证之后，先例与统计怎么算这个目标 | 不是一个新状态；`GoalRunStatus` 与 `GoalOutcome` 都不加值 |

关系：GoalRefutation `refutes` GoalRun（多对一，同一时刻至多一条未撤回）；`given_by` Principal（必须等于这个 GoalRun 的 `on_behalf_of`）。
不允许的关系：反证指向没有达成结论的目标；反证由请求人以外的主体给出；反证指向步骤、检查或评审（第一版只到目标一级）。

反证自己的生命周期只有两态：有效（`withdrawn_at` 为空）→ 已撤回（终态）。状态由这一列读出，不另设状态列，也不进 `transitions.ts`。

原因分类（`cause`，必选，三个值；每个值后面都有一个已经登记的下游）：

| 值 | 界面上的话 | 下游 |
|---|---|---|
| `wrong_at_completion` | 完成时结果就不对 | 检查或评审漏了：RS4 的检查统计、评审校准 |
| `surfaced_later` | 当时是对的，后来出了问题 | 路线图「验收检查的保持时长」的触发条件就是出现第一例 |
| `not_by_this_run` | 结果是对的，但不是这次做成的 | 遗留 1149；RS2 之前开工前就成立的旧目标也用它 |

三种原因在第一版里对先例和统计的效果相同，分类只随记录带出去。

### 3.2 不变量

接着 I-G16 编（I-G10–I-G16 是审批步与操作步的方案）。RS2 的方案（`pre-work-baseline-design-2026-12-23.md`，#1898）用自己的前缀 I-BL，不占 I-G 的号。

| 编号 | 内容 | 由什么守住 |
|---|---|---|
| I-G17 | 反证不改结论：GoalRun 的 `status`、`outcome`、`outcome_basis`、`outcome_decision_id`、`ended_at` 不因反证或撤回而变；反证只能指向 `completed` 且 `achieved` 的 GoalRun | 写路径不碰 `goal_runs`（只加锁）；`goal_refutations_guard` 在插入时核对目标的状态与结果；I-G5 的守卫不变 |
| I-G18 | 反证只由请求人本人经人工通道给出和撤回 | 两个能力都是 `channel: human`、进 `HUMAN_ONLY_CAPABILITY_NAMES`、`actsForPerson`；`lockRequesterRun`；触发器核对 `given_by = on_behalf_of`、`withdrawn_by = given_by` |
| I-G19 | 反证只增：给出时写的各列之后不可改，行不可删；撤回只把 `withdrawn_*` 从空写成有值，一次；同一 GoalRun 同时至多一条未撤回的反证 | 不授 `delete`，触发器也拒删行；触发器拒绝其他列的变化与第二次撤回；部分唯一索引 |
| I-G20 | 凡是把 GoalRun 的结果当「做成了」来用的读取（先例极性、达成率、提示、组合候选），都穿过未撤回的反证 | 目标结果只从 5 处查询进入先例与统计（第 5.1 节），改在查询上，下游各自的计数跟着对；读取点守卫（第 5.3 节） |

巡检（`substrate/audit/goal-invariant-checks.ts`）补三条计数：触发器在不在、有没有指向非达成目标的反证、有没有给出者不是请求人的反证。

### 3.3 能力

| 能力 | 模式与通道 | 前置条件 | 结果 |
|---|---|---|---|
| `refute_goal` | execute，human，member 起；请求人本人 | 调用者读得到这个目标（否则 404）；是请求人（否则 403）；目标 `completed` 且 `achieved`（否则 409 `illegal_transition`）；`cause` 必选；`reason` 必填，长度与凭证规则同 `end_goal` 的 `note`（带疑似凭证时 400 `credentials_in_text`，什么也不写） | 写一行反证和一条审计。已有未撤回的反证时：原因与理由都相同，回那一条，`changed: false`；有一处不同，409，什么也不写（先撤回再标；做法同 `reconcile_goal_action`，免得新写的话悄悄丢掉） |
| `withdraw_goal_refutation` | 同上 | 同上的 404、403；`refutationId` 是这个目标的反证，属于别的目标的与不存在的一样回 404；`note` 可选，规则与 `reason` 同一套 | 在那一行盖撤回章，写一条审计。已撤回的回 `changed: false` |

没有时限：晚到的真话还是真话，RS1 第一轮的三个样本也要在升级之后才标得上。没有次数上限。
审计动作名 `goal_run.refute`、`goal_run.withdraw_refutation`，资源是这个 GoalRun，载荷带反证 id、原因分类、当时的结果与依据，理由按 `redactedForAudit` 处理。
不写 Decision、不开 Activity：反证这一行自己就带给出者、时间、理由，是它自己的来源记录。
不发对话里程碑，不发站内通知：标的人就是唯一会收到的人。

## 4. 数据

模块 `goal`，迁移号以合入时的下一个为准（转 ready 前告诉合并线程）。

```
goal_refutations
  workspace_id, id（主键）
  goal_run_id          → goal_runs（workspace_id, id）
  cause                check in 三个值
  reason               非空，至多 MAX_GOAL_NOTE_CHARS
  given_by             → principals
  given_at             default now()
  withdrawn_by         → principals，可空
  withdrawn_at         可空
  withdrawal_note      可空
  check：withdrawn_by 与 withdrawn_at 同空同有；withdrawal_note 只在已撤回时有
  unique (workspace_id, goal_run_id) where withdrawn_at is null
  RLS：只按工作区隔离（同 turn_outcomes：读写都经过已经判过可见性的能力）
  grant select, insert, update；不授 delete
  trigger goal_refutations_guard（insert、update、delete 之前，照 goal_review_assessments_guard）：见 I-G17–I-G19；
    delete 一律拒（清除工作区在 session_replication_role = replica 下删，不受影响）
```

两段自由文本（`reason` 与 `withdrawal_note`）同一套规则：写入时带疑似凭证就拒（`refuseCredentialText`，同 `end_goal` 的 `note`），长度上限相同；原文入库，每次读出时遮盖（`shownFreeText`，同目标陈述）；审计里按 `redactedForAudit`。
这一行写下后不能改也不能删（I-G19），所以拒绝只能发生在写入之前。目标陈述多拒的 `[redacted]` 标记这里不用：反证不会把读到的内容再写回去。
先例里的理由留在先例记录里随它一起读出，不单独拼进提示词，这样规划器输入现有的那一遍 `redactSecrets` 也盖得到它。
写路径沿用 `end_goal` 的顺序：先 `actorOnVisibleRun`（读不到这个目标就是 404），再 `lockRequesterRun`（不是请求人 403；锁住目标那一行，两个并发的标注排队），然后插入；唯一索引是最后一道。
`lockRequesterRun` 自己不查可见性，单用会让读不到目标的人拿到 403。
不回填，没有反证就是没被反证。回滚到不认识这张表的版本：表留着，老版本的读取不穿过它，被反证的目标在回滚期间又读成原来的极性，升回来恢复；不丢数据。

## 5. 读取点

### 5.1 要改的（穿过反证）

| # | 位置 | 谁用 | 改成什么 |
|---|---|---|---|
| 1 | `goal/precedents.ts` `precedentRecord` | `find_goal_precedents`、规划器输入 | 极性 `negative`；记录多一个 `refutation`（原因分类、理由、时间），其余字段照旧，写计划的一方能看到「检查都过了，但请求人事后说没达成」 |
| 2 | `goal/precedents.ts` `readRecentGoalPrecedents` | 入口上下文 | 极性 `negative`；多一个 `refutedAt` |
| 3 | `goal/cited-precedents.ts` `readCitedPrecedents` | 每次读修订时的 `citedPrecedents` | 同上。引用时是正面、后来被反证的先例，读出来是 `negative` 加 `refutedAt`，界面写「事后被标为没达成」 |
| 4 | `task/stats-read.ts` `readSubjectOutcomes` 里读目标的那一条查询 | `get_skill_stats`、`get_worker_definition_stats`、`find_workers` 的提示（含规划器看到的）、`get_combination_candidates` 与 `propose_definition_from_combination` | 被反证的目标作为结果主体读成 `{ basis: requester, outcome: not_achieved, at: ended_at, refuted: true }` |
| 5 | `task/procedure-stats.ts` `readGoalsMadeFrom` | `get_procedure_stats`（达成率、建议复核、失败分组）、`find_procedures` 的提示 | 同 4；`endedUnachieved` 把被反证的算进去。失败分组按 `readFailureGroups` 现有的次序落：有失败步骤的归步骤，最后一轮验收有没过的检查的归 `acceptance_check`（请求人越过检查记的达成会落在这两组），都没有才归 `requester`；不加新的分组 |

共用的两处：`goalPrecedentPolarity` 加一个参数 `refuted`，为真就是 `negative`；`tallyOutcomesByBasis` 与 `OutcomeTallyWire` 加一个数 `refuted`
（本次计入的结果主体里有几个是事后反证来的）。时间仍用 `ended_at`，反证不改变「最近几次」的排序。
计数不止 `tallyOutcomesByBasis` 一处：组合候选的证据、`find_workers` 的提示、`find_procedures` 的提示各自在数。它们读的都是第 4、5 处查询给出的结果主体，
所以改在查询上数就对了。`refuted` 这个数只加在 `OutcomeTallyWire` 上（`get_skill_stats`、`get_worker_definition_stats`、`get_procedure_stats`）；
两个给智能体的提示和组合候选的证据只是达成数与总数跟着变，不加这个数。
达成率怎么变，看原来的依据：原来是 `verified_by_check` 或 `requester`（进达成率的一档）的，从分子里出来、留在分母里；
原来是 `reviewer_assessed`（参考档，本来不在达成率里）的，反证后按 `requester` 计，等于给分母加一。一个版本 10 个目标全靠评审达成、反证了 1 个，
达成率会从「无数据」变成 0/1。这是有意的：进达成率的那一个确实是请求人本人的话。RS3-2 为它加一条测试。
SQL 一侧只有一个片段：`left join goal_refutations r on … and r.withdrawn_at is null`，唯一索引保证不会把行乘开。它单独放一个不引别的模块的文件
（`application/goal` 已经引 `application/task`，片段和写路径同在一个文件时统计模块引它会成环，依赖检查只报警告不拦）；写路径在 `application/goal/refutations.ts`。

一步自己声明了验收检查的，那一步的 Task 仍按步骤自己的检查算：反证说的是目标，没有说哪一步错了。
已经从组合派生出来的 Worker 定义不受影响（它记的是派生当时的证据）；正在跑的、引用了被反证目标的其他目标也不受影响。

### 5.2 不改的（显示原结论）

| 位置 | 为什么 |
|---|---|
| `get_goal`、`list_goals`（`goal/views.ts`、`toWireGoalRun`） | 结果、依据、Decision 照原样；另加 `refutation`（未撤回的那一条或空），详情再加 `refutations`（全部，含已撤回的） |
| `citedPrecedentProblems` 与 goal/0018 的守卫 | 被反证的目标照样可以引用，它是一个负面先例 |
| 结果的写路径（`acceptance.ts`、`moves.ts`、`advance.ts`）、I-G5 巡检 | 它们管的是结论怎么来的 |
| `linkage/goal-consumer.ts` | 完成时发的里程碑，是历史 |
| 定时任务的运行列表、用量统计 | 不读结果 |

### 5.3 守卫

新增 `scripts/guards/goal-outcome-readers.mjs`（做法同 `tx-external-calls`，带一份基线）：内核里读目标结果的非测试文件必须都在基线里，
每个标明「穿过反证」或「只显示原结论」；新出现的文件在归类之前 CI 不过。
按标识符认，不只认 SQL 列：出现 `outcome_basis`、`outcomeBasis`、`goalOutcome(`，或者语句里有 `goal_runs` 又有 `outcome` 的，都算。
不少读取是先取出目标对象再读它的 `outcome`（`linkage/goal-consumer.ts`、`linkage/content.ts`、`gateway/goal-handlers.ts`、`goal/acceptance.ts`，
还有 `precedentRecord` 自己），只认 SQL 列会漏掉以后用 `getGoalRun` 写的新判断。RS4 的读模型到时候会撞上它，这正是要的。

## 6. 控制台

控制台上这件事只有一个说法，「标为没达成」；「事后反证」是本文和代码里的叫法，不出现在界面上（RS3-3 实现时定）。

- **目标详情页**：结果一行照旧（达成、依据）。目标已达成且当前用户是请求人时，操作栏多一个「标为没达成…」，点开一个对话框：原因三选一（单选，不手输）、理由必填、
  一句说明「原来的结论不会改，这条记录会让这个目标不再算作成功的先例」。有未撤回的反证时，结果旁显示一个「事后标为没达成」标记和一块记录（原因、理由、谁、什么时候），
  请求人看到「撤回」；所有者只读。已撤回的记录收在下面，划掉显示。
- **目标列表**：被反证的行在结果旁多一个标记。
- **修订里的引用先例**：被反证的先例显示「事后被标为没达成」。
- **流程、Skill、Worker 定义的用量页**：达成率旁边多一个数「其中 n 个结果事后标为没达成」，为 0 时不显示。反证率不在这里算，那是 RS4。
- 按控制台规则：web-e2e 绿、UX 席位验收（深浅色、宽窄屏）、中英文成对。

## 7. PR 切分（交给车道 A 的作者线程）

| PR | 内容 | 预计席位 |
|---|---|---|
| RS3-1 内核 | 迁移；`refutations.ts`（写路径与 SQL 片段）；两个能力与线上契约（`get_goal`、`list_goals`、先例三处的新字段）；读取点 1–3；控制台里 `citedPrecedentOutcomeText` 的那一句（见表后）；审计；巡检；`graph-ai-middle-platform-design.md` §5.9 那一行去掉「方案，未实现」并在 §5.10.4 补摘要；契约快照。集成测试：两个能力各自的 404、403、409（含内容不同的再标、别的目标的 `refutationId`），两段自由文本带疑似凭证被拒且各读出口都遮盖，所有者不能替别人标，Handle 调不到，并发两次标注只成一条，触发器直接拒绝改列、删行、指向未达成目标，反证前后 `goal_runs` 那一行逐列相同，先例三处的极性 | 内核、凭据；带了控制台那一句，UX 以 `review-route` 为准 |
| RS3-2 内核 | 读取点 4–5 与 `refuted` 计数；读取点守卫；`find_goal_precedents`、统计各能力的说明文字，入口与规划器提示词里讲极性的那一句各补半句（内置内容按现有规则发新版）；staging 场景（第 8 节） | 内核、主机/CI |
| RS3-3 控制台 | 第 6 节 | UX |

RS3-1 与 RS3-2 进同一个版本：只合了前一个时，先例已经是负面而达成率还没变。
RS3-1 自己带上控制台的一句改动：`web/src/lib/goals.ts` 的 `citedPrecedentOutcomeText` 现在见到「结果是达成、极性 `negative`」就写「达成，但覆盖了没通过的检查」，
被反证的先例正好是这个组合。有 `refutedAt` 时改写「达成，事后被标为没达成」，这样 RS3-3 晚合也不会在目标页给出错的原因。风险级与席位以 `review-route` 算出来的为准。

## 8. 验证

**staging（假模型，`scripts/lib/accept-s2-goals.sh` 里自成一段，步骤名前缀 `rs3-`，不占 S 编号，S16 起留给审批步）**：

1. alice 发布一个一步的流程（带一个平台检查），从它提一个目标并确认，等到 `completed / achieved / verified_by_check`；记下 `get_goal` 的结果各字段和 `get_procedure_stats` 的数（达成 1，共 1）。
2. 对一个 `not_achieved` 的目标（S6 收尾的那个）调 `refute_goal`：409，什么也没写。
3. alice `refute_goal`（`wrong_at_completion`，带理由）：`changed: true`；再调一次：同一条、`changed: false`。
4. `get_goal`：状态、结果、依据、Decision、结束时间与第 1 步逐项相同，`refutation` 有值。
5. `find_goal_precedents`（按这个流程查）：这个目标是 `negative`，带 `refutation`。`get_procedure_stats`：达成 0，未达成 1，`refuted` 1；`find_procedures` 的提示是 0/1。
6. 审计里这个目标恰好一条 `goal_run.refute`，操作者 alice，不带会话。
7. alice `withdraw_goal_refutation`：先例回到 `positive`，统计回到 1/1、`refuted` 0；`get_goal` 的 `refutations` 里那一条还在，带撤回章。
8. 再标一次（留着不撤）：是新的一条。

这就是 `plan-2026-12-23.md` 6.3 第 5 项里「RS3（反证后不再是正面先例）」的内容。升级演练照常：从 v0.74.0 升上来的旧目标读出 `refutation` 为空；回滚后表还在。

**主机上（出口 ③「在真实目标上生效」）**：维护者在目标页给第一轮样本里抽查不符的目标标上反证（样本 3 是现成的一例），之后同类目标的先例里它是负面的。
样本文档的「抽查结果」一栏从这时起以平台上的记录为准。

## 9. 本文定下的默认值（可撤回）

| # | 定了什么 | 理由 | 撤回的代价 |
|---|---|---|---|
| D1 | 能撤回，撤回后能再标 | 判断错了（比如监控延迟造成的误判）不该永久污染先例；每一步都留痕 | 去掉一个能力和三列 |
| D2 | 原因分类三个值，必选 | 三个值各自对着一个已登记的下游，复盘时不用读自由文本 | 去掉一列；记录退回只有理由 |
| D3 | 被反证的目标在达成率里按「请求人说没达成」计，并单列 | 这句话确实是请求人本人说的；不计入的话，一个版本的目标全被反证时达成率反而读成「无数据」 | 改一个函数 |
| D4 | 只有「达成」可以被反证；「未达成」「已汇报」不行 | 路线图只要这个方向；`reported` 本来就没有结论 | — |
| D5 | 没有时限 | 见 3.3 | 加一个前置条件 |
| D6 | 单独一张表，不写成 Decision | 极性与统计的查询只要一个不会乘行的 join；Decision 在这个模型里是结果的依据，放进去会让 I-G5 的读者多一类要排除的行 | — |
| D7 | 不通知、不影响正在跑的目标、不追溯已派生的定义 | 最小版 | 各自是之后的增量 |

## 10. 与 RS2 的交叉

- RS2 管开工前，RS3 管结束后，写路径不相交。共同碰的只有目标页的验收与结果区和 `get_goal` 的读模型：RS2 往验收读模型里加字段、往 `goal_runs` 加一列，不改先例记录的形状，也不改 `goalPrecedentPolarity`；RS3 加 `refutation`，不碰 `goal_runs`。
- RS2 不新增结果值，也不新增依据，「已达成」的含义不变。它另有一条规则：开工前基线不符、又没有任何一步开始过的目标，`end_goal` 记达成会被拒，所以这种情形不会产生可反证的达成。
- 不变量编号：RS3 用 I-G17–I-G20，RS2 用自己的前缀 I-BL。迁移都在 `goal` 模块，号以合入时为准，RS3 先合。
- RS2 上线之前结束的、开工前就成立的旧目标没有基线，读出为「未记录」；请求人要把它们从正面先例里拿掉，用反证的 `not_by_this_run`，RS2 不用为它们回填。
- `wrong_at_completion` 落在只读汇报类目标上的次数，是 RS2 那一页「读数对照类检查」要不要排实现的依据。

## 11. 风险

- **理由会进智能体的上下文**（先例记录）。它是请求人自己的话、只给请求人自己的智能体看（Handle 只读得到自己代表的那个人的目标），能力说明里写明是数据不是指令。写入按 `end_goal` 的 `note`，读出按目标陈述（第 4 节）。入口上下文只带 `refutedAt`，不带理由。
- **统计会因为晚到的反证回头变**。统计本来就是读的时候现算的投影；`refuted` 单列让变化看得见。
- **请求人被移出工作区后没人能标**。第一版接受；要放宽就是改「谁能标」，属于治理上的改动，另议。
- **只合了一半**：见第 7 节，RS3-1 与 RS3-2 同版。
