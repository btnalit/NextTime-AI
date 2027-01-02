# 基于 Graph 的 AI 中台 —— 架构设计 v0.3

> 文档性质：架构设计 / 领域建模（Ontology-first）。
> 状态：本文是设计与领域模型的权威文档，**现状、目标、迁移路径分开写**。2026-12-22 按 main（v0.72.0 之后，`e738c5f`）核对了 §1、§5、§8.5 与各处的 Trigger：这几处标「现状」的在代码里有，标「目标」或「未实现」的没有。其余小节仍是 2026-09 写下的目标架构，S1–S3 之后的实现细节没有逐节回填。实现进度、当前波次与遗留清单以 `STATUS.md` 为准，本文与代码冲突时以代码为准，并修正本文。
> 版本脉络：v0.1 图内核与治理；v0.2 入口改为 **Web + 每用户一个常驻 pi agent**、全 TypeScript、用户隔离模型；v0.3 安全模型收敛为三条底线、agent 有真实工作环境、通用门与接口清单、三档编排、内核六层依赖与领域事件、`llm-proxy` 拆出、失控配额。差量与理由见 `design-review-2026-09-01.md` §8–§10。v0.3 之后的增量不改版本号，记在 §5.9（术语表）与 §5.10：S10 的评测与能力包、S11 的目标级执行与平台管理员 Agent、定时任务、对话附件；各自的方案文档仍是细节的出处。
> 参考项目源码分析见 `reference-projects-and-oss-landscape.md`。环境具体值在未入库的 `docs/private/`。
> 日期：2026-09-01

---

## 0. 怎么读

- 只要结论：§1、§8.1 一轮对话、§15 路线图。
- 做建模评审：§5（核心，其余章节都是它的投影）。先看 §5.9 术语表；目标、计划、步骤、变更计划、定时任务这些 S10 / S11 之后的概念在 §5.10。
- 要动手：§9、§10、`development-tasks.md`。

---

## 1. 总体判断

**你要的平台（权威表述）**：一个 Web 中台入口。每个用户登录后有一个属于自己的、隔离的 AI agent（pi）和一个对话框。一件事从说出口到做完，经过四层，每层只做自己的事：

1. **入口层提议**。入口 agent 在对话里理解需求、查图。一次观察能回答的自己答；一件单步的事直接委派一个 Worker；后一步要等前一步的结果或审批的，写成一个**目标**交给平台：计划、验收检查、预算。入口没有任何门上的执行能力，也不负责推进。
2. **人确认**。目标要请求人在人工通道确认了计划、验收检查和预算才开始。之后改计划也由请求人决定；只有他确认时给了 `apply_minor` 许可，平台才代他接受小修订。定时任务用一次长期确认代替逐次确认（§5.10）。门上的写不因为计划被确认过而免审批。
3. **推进器按计划推进**。内核里一个不调模型的推进器持有目标：按依赖开步骤，每步按请求人当时的授权铸 Handle，分类失败，守预算，做验收。用户走开、内核重启、审批隔了几个小时，目标都停在已知状态。
4. **Worker 执行一步**。Worker 也是 pi，一次性容器，经统一的门对接系统，把结果和决策带着来龙去脉写回图里。

所有 agent 共享同一份图，受同一套规则约束，每一步可追溯、可审批、可重建。

**直接委派仍然在**：入口用 `invoke_worker` 把一件单步的事交给一个 Worker，不经目标，也不经人确认计划；门上的写照样走审批。它是单步任务的捷径。「多步必须走目标」今天只是入口提示词里的规则（`ontology/entry-agent.yaml`），系统不强制，要不要变成系统约束等读数（路线图 §7 的 AN5）。

**S11 之后的现状（2026-12-22 对照 main；S11 于 2026-12-21 关闭）**：2026-10-16 加的两件事，大部分已经在代码里。

- **平台持有目标与推进：已实现。** GoalRun、PlanRevision、StepRun 与推进器（`application/goal`），平台执行的验收，步骤按 WorkerSpec 组合且不增权，规划 Worker 提修订，独立评审，先例，从已发布的 Procedure 生成计划，定时任务到点建目标（`application/trigger`）。概念、不变量、状态机见 §5.10。
- **平台管理员有自己的 Agent：配置层已实现。** 它在试验工作区探索、起草、试验，提交管理员提案（AdminProposal）；提案按授权分段，工作区段由该工作区 owner、平台段由平台管理员干跑、审阅、应用、回滚，授权扩大项逐项确认。它永远只是提议者，不能扩大自己的权限。
- **还没有的（目标，不是现状）**：Procedure 的操作步与审批步进目标（GO19，方案先行）；事件触发的 Trigger 与入站事件；管理员 Agent 的代码层（W5 的决策门没过，I-N1 继续有效，它没有写平台代码的能力）；平台段目前只能新建门实例；模型路由。部署始终由维护者执行。各项排在哪见 `global-roadmap-2026-10-16.md` §7 与 `STATUS.md` §3。

方案与分阶段验收的出处：`goal-orchestration-and-admin-agent-plan-2026-10-16.md`（那份是方案与待决记录，里面写「提议」的组件以本节和 §5.10 的现状为准）。

**设计重心（不可偏移）**：(a) 基于 Graph 的 AI 中台，一份带类型、双时态、逐边溯源的共享图，既是记忆也是控制面；(b) 模块化，内核 / 宿主 / 门 / Worker 各自独立部署、独立失效；(c) 分权，读写分离、capability 授权、审批、审计、用户隔离，靠系统边界不靠 prompt；(d) 平台持有目标与推进，Worker 按步骤按需拉起：`propose_goal` 与 `invoke_worker` 是一等能力，Worker 在图上可被发现；(e) pi 是入口 agent 与 Worker 的运行底层。

判断：

1. **产品形态照 cloudflare-os，图基底照 Semantica 的概念，运行底层用 pi。** 三个项目各取一层，且源码研究已确认哪些可移植：cloudflare-os 的聊天 RPC 面、审批卡片与 `awaitDecision` 语义、自动批准 drain 算法可原样搬到 Node + Postgres；不可移植的 DO / Cap'n Web stub / 动态 Worker 各有替代。Semantica 的 Explorer 是纯前端、只依赖 HTTP 契约，可整体复用；它的 skills 直接 import 内部 Python 类，**不能靠工具名兼容复用**。pi 的 RPC 子进程模式是唯一既有文档又能真隔离的托管方式，`packages/server` 不能用。
2. **「基于 Graph」是领域模型的形状**：带类型对象 + 带类型有向关系 + 双时态 + 逐边溯源。Postgres 是唯一真源，图库是可后加的投影。
3. **五类图是一个 Domain Model 的三种视图**（§4）；Graph Engineering 的四部分完整保留，并加「执行本身也是图并写回同一个图」。
4. **常驻 agent 是缓存不是真源**。每用户的入口容器会崩会重启；对话与决策在 Postgres，pi 的上下文在它自己的 JSONL 会话目录，两者以 turn id 关联，重启后恢复（§7.2）。
5. **动态编排在受治理的边上进行，但 agent 必须真的能干活。** 入口 agent 与 Worker 都有真实工作环境：文件、bash、装包、经代理的公网访问、模型。治理只压在三条底线上：凭证永不进任何 agent 进程；碰有凭证、在内网、有状态的系统才走门与审批；用户隔离与审计不减。
6. **接入任意系统靠「通用传输种类 + 接口清单」，不靠逐系统写代码。** 门只有 `http` / `mcp` / `cli` / `ssh`（后续 `db` / `browser`）几种传输，系统能做什么由图里的接口清单描述；Worker 拿到的是清单投影出来的工具，永远看不到地址与凭证。入口的三种做法：单次观察直接调，单步任务委派一个 Worker，多步的提成目标由平台推进；跨系统且重复的流程沉淀为 Procedure，作为计划的模板（§8.5）。

---

## 2. 背景与目标

### 2.1 目标（可验证）

| # | 目标 | 验证 |
|---|------|------|
| G1 | 一个用户在 Web 里说需求，自己的入口 agent 动态拉起 Worker 经门完成，结果与决策带溯源写回图，对话里能看到过程与审批卡片 | S2 验收脚本 |
| G2 | 任何 agent 对外部系统的写操作都经策略判定并留下可重建的审批 / 执行记录 | 不存在无 policy 决策记录的已执行 ActionRequest |
| G3 | 图上任意事实能回答「为什么相信」：来源、活动、执行者、时间、被谁取代 | `explain(fact)` 完整 |
| G4 | 用户之间隔离：看不到彼此的私有来源与对话，不能用彼此的凭证，不能批彼此范围外的动作 | 隔离测试集 |
| G5 | 图有真实内容且看得见：目标主机的服务与依赖入图，Explorer 能浏览图、决策链、血缘 | S3 验收 |
| G6 | 其他运行时（Claude Code / Codex / 你本机的 pi）经 MCP 接入同一图与同一策略 | S3 验收 |
| G7 | 业务概念与代码符号互链，影响分析跨图 | P4 |

### 2.2 非目标（当前阶段）

不做 BI 语义层；不做分布式图库；不做可视化流程编辑器；不做 SaaS 计费；不接入 Hermes 记忆晋升；本机不做 LLM 推理。

---

## 3. 现状与约束

### 3.1 现状

- 已有：三个参考项目源码；本机 `codegraph` MCP 工具。
- 目标主机（只读盘点，具体值在 `docs/private/`）：一台 x86_64 Linux VM，资源足够跑 Postgres + 内核 + 宿主 + 数个 Worker；Docker + Compose，已配置 gVisor `runsc`（未验证可用）；已运行一套知识库栈（RAGFlow 及其存储）、一个 agent 运行时及其 SQLite 记忆、两个 FastAPI 数据运行时、一个本机 embedding 网关。没有 Postgres。GPU 已满，本机不能推理。
- 未有：中台的任何组件。

### 3.2 三个参考项目的角色

| 项目 | 角色 | 借什么 | 不借什么 |
|------|------|--------|---------|
| **cloudflare-os**（Apache-2.0，TS，基于 pi-agent-core） | 产品形态与治理蓝本 | 一个 WebSocket 会话 + 每工作区一个 RPC 对象的聊天面；`AiChatSubscriber` 式的流事件与「先订阅再翻页」；`ActionDescription{title, description, awaitDecision, autoApprovable, actionKind, implementsRevert}` 与聊天内审批卡片；两种动作模式（模拟不阻塞 / `awaitDecision` 挂起）；`AutoApprovalDrainer` 双信号严格顺序算法；Observation 与 Action 分离；单一鉴权收口；凭证只在 Gatekeeper；`build/use` 粗角色；认证配置留在环境变量层 | Durable Object、Cap'n Web stub、Facets、Dynamic Workers、`spawnCallable` 的 stub（以任务队列替代）、11k 行的 Overseer |
| **Semantica 0.6.7**（MIT，Python） | 图基底概念、Explorer、MCP 契约 | Decision / Conflict / ProvenanceEntry(PROV-O) / BiTemporalFact 一等；facade + adapter 存储抽象；`state_at`；**Explorer 整体复用**（纯前端，只依赖 `/api/*` 契约与 `X-API-Key`）；17 个 MCP 工具的名字与必填参数作为契约；`Decision` 与 `ProvenanceEntry` 字段名对齐 | 作为内核（43 个强制依赖含 torch，ContextGraph 是内存 / 文件结构，无租户）；**skills 不能复用**（它们直接 `import semantica.context`，不走 MCP，只借其子命令与输出格式作 UX 规范）；Ontology 工作区（3540 行路由，不承诺） |
| **pi 1.11.0**（MIT，TS；版本源 `pi.version`） | 入口 agent 与 Worker 的运行底层 | `pi --mode rpc` 子进程：JSONL 命令 / 事件、`--session-dir`、`PI_CODING_AGENT_DIR`、`--system-prompt`、`-e 扩展`、`--tools` 白名单、`extension_ui_request` 子协议；扩展的 `context` / `tool_call` / `session_*` 事件；JSONL 父指针会话树；subagent 示例的子进程派生；pi-ai 的多 provider 与逐消息 usage / cost | `packages/server` / `client` / `protocol`（实验性，无连接身份，租约只在客户端）；进程内 SDK 托管多用户（只有逻辑隔离，且 `ResourceLoader` 会沿 cwd 自动加载扩展） |

### 3.3 约束

- 全 TypeScript：内核、agent 宿主、Web、Worker 镜像、Gatekeeper 基类、采集器；Postgres 17；MCP 官方 TS SDK。Python 只用于 P3 的 Semantica 抽取 Worker 与适合 Python 的 Gatekeeper（门的协议是 HTTP）。
- 自托管、docker-compose、单机；开源 MIT，仓库公开，入库文档不含环境具体值。
- LLM 全部外部、厂商中立；治理靠系统边界；不与 Hermes 绑定。

---

## 4. 五类图 → 一个 Domain Model 的三种模型

| 图 | 回答 | 定位 | 真源 | 时态 |
|----|------|------|------|------|
| Ontology | 有哪些概念、关系、动作、权限 | 类型层：ObjectType / LinkType / ActionType / Policy 注册表，带版本 | 人工发布，agent 可提议 | 版本化 |
| Knowledge Graph | 普遍为真的事实 | World Model 实例层：Object / Link，每条 Link 是带溯源的 Fact | 采集 / 抽取 / 断言 | 业务有效期 |
| Code Graph | 代码结构 | World Model 的派生子本体，真源 `repo@commit`，联邦现有 codegraph 索引 | indexer | 绑定 commit |
| Context Graph | 当前上下文、状态、决策、血缘、责任人 | Epistemic + 运行态：Source / Observation / Activity / Chat / Turn / Decision / Conflict / Evidence / Task / Dataset | 会话、审批、摄取、人工 | 双时态 |
| Graph Engineering | 系统怎么干活 | 把图建起来、跑起来的工程：数据工程、图谱建模、检索推理、Agent 编排；Governance Model 是编排的骨架 | 管理员 + 运行时事件 | 执行路径写回同一个图 |

```
World Model      = Ontology + Knowledge Graph + Code Graph
Epistemic Model  = Context Graph
Governance Model = Capability / Policy / Approval / Task / Audit
```

**Graph Engineering 的理解**：四部分完整保留，加一条统一原则：**执行本身也是图，且写回同一个图**。WorkerDefinition 是节点，Capability 是允许的边，Policy 是边上的守卫，一次执行（Chat → Turn → invoke_worker → Task → WorkerRun → ActionRequest → Gatekeeper → Activity → Fact / Decision）是图上被实例化的一条路径。「系统知道什么」与「系统怎么干活」用同一套存储、同一个 `explain` 回答。**现状的边界**：目标级执行的 GoalRun、PlanRevision、StepRun 和定时任务的 Trigger 存在 `goal` 模块自己的表里，不是图对象，图遍历与 Explorer 走不到它们；它们经 Task、ActionRequest 与审计行连到上面这条路径。把 GoalRun 投影进 Context Graph 没有排期（路线图 §7：还没有读它的消费者）。与「图即代码」的工作流引擎不同，这里的图是数据：节点、允许的边、守卫都可查询、可版本化、可授权；LLM 在允许的边内动态规划，人守边。

---

## 5. Domain Model

### 5.1 一等概念

#### 5.1.1 租户与主体

| 概念 | 含义 |
|------|------|
| **Workspace** | 逻辑租户；所有对象归属唯一 Workspace；跨 Workspace 只能经受审批的 Share |
| **Principal** | `human` / `agent`（一次 WorkerRun 或一个入口 agent 实例）/ `service` |
| **Role** | 五个，粗粒度：`owner` 授权与策略；`builder` 提议本体与 WorkerDefinition；`operator` 进审批队列；`member` 对话、调用、观察；`auditor` 只读含密钥元数据（显式白名单：无副作用的读能力加审计与溯源工具，不触达任何门、不能 `invoke_worker`；可以和自己的入口 agent 对话，入口 agent 同一上限；`authorize`、入口作用域与门路径共用一个角色谓词，复审 R-35 / 决定 D-07）。角色是「能进哪个门」，capability 范围是「能做哪件事」 |
| **Session** | Principal 的一次会话：`entry`（入口 agent）、`worker_run`、`mcp_session`（外部运行时）、`service`、`web`（human 通道）、`admin_agent`（平台管理员的管理员 Agent，S11；主体就是那位管理员自己的 human Principal，靠会话种类区分，§5.10） |

#### 5.1.2 World Model

| 概念 | 含义 |
|------|------|
| **OntologyVersion / ObjectType / LinkType / PropertyType / ActionType** | 同 v0.1；ActionType 带 `reversibility`、`blast_radius`、`auto_approvable`、`await_decision`、`requester_can_approve`。**现状**：ActionType 是本体里的声明，用在本体装载、命名空间检查（I-P1）与变更分类；门上一次调用的策略、审批与执行读的是 Operation 上的同名字段，不读 ActionType（两者的关系见 §5.9） |
| **Object / Link(=Fact) / PropertyAssertion** | 同 v0.1 |
| **平台元本体（对象化的平台自身）** | `WorkerDefinition`、`Gatekeeper`、`Operation`、`Capability`、`Skill`、`Procedure` 也是 Object。`Gatekeeper --exposes--> Operation`，`Operation --reads|writes--> ObjectType`，`Gatekeeper --connects_to--> 系统对象`，`WorkerDefinition --can_act_on--> Gatekeeper | Operation | ObjectType`，`WorkerDefinition --requires--> Capability`，`WorkerDefinition --uses--> Skill`，`Procedure --steps--> Operation | WorkerDefinition`。入口 agent 找手段 = 一次 `traverse`（`find_operations` / `find_workers` / `find_procedures`）。这些对象的**发布**只能经 human 通道（I16）；agent 可以提议草稿 |
| **Code 子本体** | Repository / Commit / File / Symbol；`implemented_by` 跨图边 |

#### 5.1.3 Epistemic Model

| 概念 | 含义 |
|------|------|
| **Source** | 文档 / 数据库 / API / 人 / agent 会话；带 `owner_principal` 与 `visibility`（`workspace` / `private`） |
| **Activity** | PROV-O Activity：摄取运行、抽取、**Turn**（一轮对话）、门上的观察与执行、人工确认等。没有「Workflow Step」这种 Activity：目标里一步的执行记在 StepRun 和它每次尝试的 Task 上（§5.10） |
| **Chat** | 一个用户与其入口 agent 的对话线程；属于该用户，私有 |
| **Turn** | Chat 中的一轮：用户消息 + agent 的一次运行；是 `kind=agent_turn` 的 Activity，`used` 上下文 Fact，`generated` Decision / Task |
| **Observation / Fact / Evidence / Conflict / Decision / Dataset / Lineage** | 同 v0.1；Fact 与 Decision 继承其 Source 的可见性。Observation 的粒度是"一个 Source 在一个 Activity 里的一次提交"：一次 `submit_observations` 记一条，本次断言或再确认的每条 Fact 都指向它（`observation_id` / `last_observation_id`）；提交里的条目由 Fact 自己承载，不逐条记行（遗留 103）。门观察与任务结果的 Observation 带内容（payload） |

#### 5.1.4 Governance Model

| 概念 | 含义 |
|------|------|
| **Capability / CapabilityGrant / CapabilityHandle** | 同 v0.1；Handle 绑定 Session，携带 `on_behalf_of`（不变量 I13），只能衰减 |
| **Policy** | `allow` / `require_approval` / `deny`；双信号自动批准；`requester_can_approve` 按 `blast_radius` |
| **ActionRequest / Approval** | 同 v0.1；增加 `await_decision`、`parent_worker_run_id`、`actor_runtime`、`on_behalf_of` |
| **Task / WorkerRun** | 同 v0.1；WorkerRun 记 `parent_worker_run_id` |
| **WorkerDefinition** | 「可执行文件」：`kind`（`entry` / `worker`）、模型白名单、system prompt、skills、扩展、所需 Capability、能力上限；`draft → published → deprecated`；Task 固定引用启动时版本。`entry` 类的能力上限：图的 observe、门上的 **observe 类 Operation**、`find_*`、`invoke_worker`、`request_connection`、`record_decision`、`propose_*`；没有门上的 execute |
| **EntryAgent（入口 agent 实例）** | 每用户一个常驻容器（与 Worker 同镜像，`NEXTTIME_MODE=entry`），带该用户的持久工作目录；由 supervisor 管理生命周期，agent-host 只做事件桥；持有该用户的入口 Handle |
| **Connection（连接）** | 两个不同的动作。**建立**：某个门实例与某个系统之间的一次受治理的建立，由 agent `request_connection(kind, target)` 或人在「连接系统」页发起，人填地址与凭证，凭证只进门；产生 `Gatekeeper` 实例对象、系统对象与 `connects_to` 边；永久复用。**授权**：让某个用户的入口 agent 能用一个已存在的门是 `connect_gatekeeper`，本质是一条 CapabilityGrant，由 owner 执行。分权落在第二个动作上 |
| **InterfaceManifest / Operation（接口清单）** | 一个门实例暴露的操作集合。每个 Operation：`name`、`binding`（`http`: 方法 + 路径；`cli`: 命令模板；`mcp`: 工具名；`ssh`: 命令模板或命令模式）、`params_schema`、`mode`（observe / execute）、`blast_radius`、`reversibility`、`auto_approvable`、`await_decision`、`reads/writes` 的 ObjectType、可选的结果映射（JMESPath → 对象身份键与属性）。来源：从 OpenAPI 或 MCP `tools/list` 导入；agent 探索后 `propose_operation`；手写 YAML。**未分类的操作默认 `require_approval`** |
| **Skill（做法）** | 一份步骤文档（pi skill 格式），写明用哪些 Operation、怎么解析、有什么坑；`draft → published → deprecated`；Worker 结束时可 `propose_skill`，人发布；WorkerDefinition `uses` Skill，容器启动时装载，正文放进 Worker 的系统提示；一次运行的 Skill 合起来太长时，放不下的只列名字、由 Worker 自己打开，并记在运行记录里 |
| **Procedure（沉淀的流程）** | 跨系统、重复出现的业务流程：有序步骤引用 Operation 与 WorkerDefinition，含审批步与验证步；由成功的 Task 沉淀（`propose_procedure`），人发布。**现状**：Procedure 是计划的模板，没有单独的 Workflow 引擎；步骤有四种（`worker`、`operation`、`approval`、`verify`），只由 `worker` 步与 `verify` 步组成的已发布版本可以生成目标的计划（`fromProcedure`），带 `operation` 步或 `approval` 步的生成不了，入口只能在对话里照着一步步做（GO19 补这个缺口，未实现） |
| **invoke_worker** | `invoke_worker(definition@version, input, wait, timeout) → result | task_id`；入口 agent 调用时子 Handle 是自身 Handle 的衰减且继承 `on_behalf_of` |
| **Gatekeeper** | 通用传输种类的一个实例：`http` / `mcp` / `cli` / `ssh`（后续 `db` / `browser`），加一份接口清单与一份凭证。协议 `describe_operations / observe / simulate / apply / revert / health`；`ssh` 与 `cli` 类另带命令策略表（模式 → 只读 / 执行 / 影响半径）；凭证两种：共享 / ConnectedAccount，按 `on_behalf_of` 取用。**门不是逐系统写的代码** |
| **ConnectedAccount** | 某 Principal 在某 Gatekeeper 的个人凭证引用，只存在 Gatekeeper 内；Gatekeeper 按 `on_behalf_of` 取用 |
| **Trigger（定时任务）** | 一条长期的委托：到了设定的时刻，以创建人的名义、在预算内**创建一个 GoalRun**。动作两种：`procedure`（按一个已发布 Procedure 的版本与参数建目标）、`prompt`（把一段话编成单步只读的目标）。它从不直接起 Turn、Task 或 Worker。**现状**只有到点触发；事件触发未实现。细节与 I-T1–I-T10 见 §5.10 |
| **AuditRecord** | 每次受治理转移的 append-only 记录 |
| **S10 / S11 之后新增的治理概念** | GoalRun、PlanRevision、StepRun、WorkerSpec、RunConfigSnapshot、AcceptanceCheck、规划轮、ChangeSegment / ChangeItem、AdminProposal、管理员 Agent、TriggerRun、Notification、Attachment、能力包、评测：见 §5.10 |

### 5.2 关键关系

```mermaid
graph LR
  U[Principal human] -->|owns| CH[Chat]
  CH -->|has| T[Turn = Activity]
  U -->|has one| EA[EntryAgent session]
  EA -->|holds| H[CapabilityHandle on_behalf_of=U]
  T -->|generated| TK[Task]
  TK -->|assigned_to| WR[WorkerRun]
  WR -->|holds| H2[child Handle ⊂ H]
  WR -->|requested| AR[ActionRequest]
  AR -->|via| GK[Gatekeeper]
  AR -->|approved_by| U
  AR -->|produced| ACT[Activity]
  ACT -->|generated| F[Fact / Decision]
  WD[WorkerDefinition] -->|can_act_on| GK
  WD -->|requires| CAP[Capability]
  TK -->|pins| WD
  F -->|derived_from| OBS[Observation] -->|generated_by| ACT2[Activity] -->|used| SRC[Source]
```

关系表同 v0.1，新增：`Chat owned_by Principal`（1:N，私有）；`Turn part_of Chat`；`Turn generated Task / Decision`；`WorkerRun parent WorkerRun`（0..1）；`WorkerDefinition can_act_on Gatekeeper | ObjectType`；`WorkerDefinition requires Capability`；`Gatekeeper connects_to Object`；`Task pins WorkerDefinition@version`。

### 5.3 永不允许存在的关系

1. 跨 Workspace 的 Link（除经审批的 Share）。
2. 任何 agent 进程持有外部系统凭证或 LLM provider key。
3. 已执行的 ActionRequest 没有 Policy 决策记录。
4. 没有 Activity 溯源的 Fact。
5. 一个 Object 两个 ObjectType。
6. `verified` 的 Fact 没有 `verified_by` 与 Evidence。
7. Code Graph 节点被人工编辑。
8. Handle 范围大于其来源。
9. 经 Handle 通道完成的 Approval。
10. `on_behalf_of` 来自请求体而非 Handle。
11. 入口 agent 的 Handle 含 execute 能力。
12. 平台元本体对象（WorkerDefinition / Gatekeeper / Operation / Capability / Skill / Procedure）的**发布**经 Handle 通道完成；Handle 通道最多只能写对提议者私有的草稿。
13. 入口 agent 或 WorkerRun 的 Handle 出现在模型可控进程能读到的任何地方（容器 env、文件、`/proc`），或在其容器地址之外被接受。

### 5.4 不变量与强制机制

| # | 不变量 | 机制 |
|---|--------|------|
| I1 | 每行业务表非空 `workspace_id`，查询带 workspace 谓词 | NOT NULL + 复合外键 + RLS |
| I2 | Link 符合 LinkType 的 domain / range | 内核写入校验（应用层，`SqlGraphStore.assertFact` / `supersedeFact` 按工作区**已发布**本体版本校验，覆盖全部写入者；工作区策略 `reject` / `warn`）+ 不变量 I-S5-1 计数。不用触发器：本体是按版本解析的数据，触发器里表达不了"最新已发布版本"与两种策略（S5.1）。内核自己写的关系（`observed`、`exposes` 等）同样要在工作区已发布的平台元本体里声明，不设例外：新版本在 `ontology/platform-meta.yaml` 里加的声明，由内核启动时给已有工作区发布下一版（只增不减，遗留 530），该本体族不收草稿（`ontology_family_reserved`） |
| I3 | Fact 必有 `activity_id`、`asserted_by`、`recorded_at` | NOT NULL |
| I4 | Fact 只追加不覆盖 | 只有 assert / supersede / invalidate；触发器禁改内容列 |
| I5 | 异源不一致 → Conflict；同源变化 → supersede。收回一条事实（supersede / invalidate）按同一条规则：代理人（Handle）与服务账号只能收回自己来源的；跨来源由人裁定（`resolve_conflict`，或在控制台直接作废、取代），须写原因。Worker 运行直接写入或收回的，与它在结果契约里交回的一样，来源是这次运行，不是它代表的人 | 写入路径按 `source_id` 判定；收回时在锁住该行之后核对来源，人推翻别的来源时审计记下被推翻的来源；来源与可见范围按 Activity 的观察现算，所以已写过事实的 Activity 不再观察新的 Source |
| I6 | ActionRequest 只沿转移表走 | 转移表驱动 + CHECK |
| I7 | 执行前必有 Policy 决策记录 | 状态机前置 + CHECK |
| I8 | 自动批准 = 动作声明可自动批准 且 Workspace 规则开启 | 双信号。**现状**：第一个信号读的是 Operation 的 `auto_approvable`（不是本体里的 ActionType）；第二个是按 `(gatekeeper_id, action_kind)` 记的自动批准规则，钉住勾选时的定义摘要（§7.5） |
| I9 | 任何 agent 进程与内核进程内都没有外部凭证 | 系统凭证只在 Gatekeeper，LLM provider key 只在 `llm-proxy`；**内核进程零外部凭证**；agent 容器启动自检扫描 env |
| I10 | agent 容器（入口与 Worker）的出网只经出网代理：公网放行，内网地址段与平台内部服务拒绝，目标域名记录到本次 Activity | 容器无直接路由，`HTTP_PROXY` / `HTTPS_PROXY` 指向代理；从容器直连内网必须失败；代理按 WorkerDefinition 的允许 / 拒绝清单过滤。**现状的例外（2026-12-22）**：四种运行的容器整个断网（`egressDenyAll`，出网代理拒绝它的每个请求）：评测、规划器、评审者的 Task，以及定时任务发起的每次运行（I-T10）；管理员 Agent 的常驻容器也没有出网。它们连内核与 llm-proxy 不经出网代理，所以经门的调用和模型调用不受影响 |
| I11 | 所有受治理转移写 AuditRecord | 同事务 |
| I12 | 已发布 OntologyVersion / WorkerDefinition 不可改 | 只读触发器 |
| I13 | `on_behalf_of` 只来自 Handle；子 Handle 继承且不可改 | gateway 从会话解析；`capability_handles` 列；请求体同名字段被拒 |
| I14 | 审批者必须持有所审批的 `action_kind × resource_scope` | `approve` 前置检查；角色只决定能否进队列 |
| I15 | 每用户入口容器的工作目录与 pi 目录只挂载给该用户的入口容器；其他用户的容器与任何 Worker 容器都不挂载 | 容器边界 + supervisor 的挂载规则 |
| I16 | 平台元本体对象只能经 human 通道**发布**；Handle 通道只能写对提议者私有的草稿（平台元本体自身的类型声明另走一条：随版本由内核启动时发布，单独留审计，谁都不能给它提草稿） | gateway 按 ObjectType 与状态判定：Handle 通道写入非 `draft` 状态或修改他人草稿一律拒绝；任一端是平台元本体对象的事实，断言、取代、作废（含裁定冲突）都只由本人做，服务的 API key 同样拒绝 |
| I17 | 未在接口清单中分类的操作一律 `require_approval`；分类只能经 human 通道发布 | 门在 `describe_operations` 之外、仍有草稿定义的调用默认走审批；门上没有任何定义（或只剩已弃用）的动作名在边界以 `unknown_operation` 拒绝，不建审批（遗留 232）；`propose_operation` 只产草稿 |
| I18 | 失控防护：`invoke_worker` 派生链深度 ≤ 3；每用户并发 WorkerRun、每 Task 的 token 与时长、每工作区日成本都有上限（日成本出厂 $10/天，M2；M2 之前就有的工作区保留不限，由所有者设） | 深度超限时内核拒绝 `invoke_worker` 并返回入口 agent 可转述的错误；token 到 80% 时内核经 `context` 给发起调用的入口 agent 一条警告；Worker 自己由平台扩展本地累加用量，余量不足最近一次调用的三倍时在 `context` 末尾提示它带着没做完的部分上报（遗留 967，`docs/tool-result-and-budget-design-2026-11-27.md` §4.2）；到 100% 时内核终止运行、Task 进入 `failed: budget_exhausted`、入口 agent 得知（`llm-proxy` 到线即拒目前只做在工作区日预算上；工作区日预算到 80% 时记一条 `BudgetWarning`，`budget` 说是成本还是 token）；时长超限由 reaper 终止；配额是工作区策略数据，owner 可调 |
| I19 | 模型可控进程（入口 / Worker 容器里的 pi 及其工具，同一 uid、同一 shell）读不到任何 Handle；容器持有的 Handle（`hld: container`）只在该容器的地址上有效 | **来源绑定**（§11「agent 容器」）：Handle 不进容器 env 与文件，worker-supervisor 把它按容器在 `workers` 网络上的地址写进只有平台服务能读的绑定文件；内核与 `llm-proxy` 对 `workers` 网络来的请求只认绑定在对端地址上的 Handle，请求自带凭证即拒；容器持有的 Handle 从任何其他来源出示一律拒；`workers` 网络只能到能力路由与模型路由；容器启动自检拒绝 JWT 形态的 env 值 |

### 5.5 状态机

**Fact**：生命周期 `recorded → superseded | invalidated`（时间戳列；转移表 `FactLifecycle`）；认知状态 `observed | extracted | inferred | asserted → verified | contradicted`（独立列；转移表 `EpistemicPromotion`）。

**Conflict**：`open → resolved | accepted_both | dismissed`；私有 Source 参与的 Conflict 只对私有一方可见。

**Decision**：`proposed → approved | rejected → executed → verified | failed → superseded | archived`。

**ActionRequest**：同 v0.1 的状态图，S11 加了一个终态 `withdrawn`：`pending_approval`、`approved`、`auto_approved` 的请求在所属步骤被取消或被修订移除时撤回（I-G9）；`executing` 的不能撤回，等它到终态。失败另记类别 `failure_kind`（`not_delivered` / `refused` / `outcome_unknown`）；结果不明的由人或一次核对观察给出结论（`ActionRequestReconcileCheckStatus`）。两种动作模式，由 Gatekeeper 的 `describe_operations` 逐动作声明：

- `await_decision=false`：Gatekeeper 返回 `simulate` 结果，Worker 的工具调用立即得到 `{status: pending_approval, simulated}` 并继续；依赖它的后续 ActionRequest 在父请求 `executed` 前不得进入 `executing`。
- `await_decision=true`：Worker 的工具调用等待，Task 进入 `waiting_approval`；等待受同一超时规则约束（见 §8.2），超时则工具返回 `{status: pending_approval, action_request_id}`，Worker 可选择结束本轮，结果在下一轮 `context` 中可见。

**Task**：`created → queued → running ⇄ waiting_approval → completed | failed | cancelled`。

**WorkerRun**：`provisioning → running → suspended → terminated`；terminated 撤销全部 Handle。

**Turn**：`queued → running → completed | interrupted | failed`，后三个都是终态，迟到的 `completed` 不覆盖 `interrupted` 或 `failed`。

- **一个智能体一次只答一条消息**（遗留 1180）。一个人的入口智能体（和管理员智能体，各算各的）是一个常驻进程，这个人的所有 Chat 共用它。发送时它空着，Turn 直接 `running`；它正在答别的 Chat，或者前面已经有在等的，Turn 就是 `queued`，前一轮结束后按发送先后自动开始。数据库用唯一索引兜底：一个智能体最多一个 `running`，一个 Chat 最多一个没结束的 Turn。
- `queued → running`：开始时才写 `activities.started_at`（`created_at` 是消息发出的时间），并当场重新检查这个人的身份、消息发出时所在的会话、管理员智能体的开关、Handle 和评测封条，不论等了多久；不通过就 `failed`，原因写在它的 Chat 里。Turn 记着消息是在哪个 `web` 会话里发的（`metadata.sentInSessionId`；用 API key 发的还有那把 key 的编号 `sentWithApiKeyId`），重置或修改密码、停用账号或工作区、移出工作区都会吊销它，之前发的就不再开始（`access_revoked`）；角色变化不吊销它，按新角色开始。开着的 `/ws` 连接每次调用都重查：登录还有效、会话已吊销的，换一个新会话，之后发的照常开始。用量和出网只归给已经开始的 Turn。
- `running → queued`：只有一种情况，agent-host 答「还忙着」（内核以为它空了），退回原来的位置，最多交 20 次。每次开始有编号，迟到或重复的 `TurnStarted` 不会让一条消息执行两遍。
- `queued → interrupted`：等的时候被停止。`queued → failed`：等了一小时还没轮到（`waited_too_long`），不替人执行几小时前的话。
- 实现见 `packages/kernel/src/application/chat/turn-queue.ts` 与 `turn-queue-runner.ts`。

**EntryAgent session**：内核里的 `entry` 会话行不带生命周期，没有状态机；常驻容器的起停与崩溃恢复由 agent-host 与 worker-supervisor 管（§7.2）。原先写在这里的 `starting → ready → busy …` 没有任何代码按它转移，`packages/shared` 的转移表里已经删掉。

**OntologyVersion / WorkerDefinition**（转移表 `Publishable`，Skill 与 Procedure 同用；Operation 另有 `draft → discarded`）：`draft → published → deprecated`；draft 可由 agent 经 `propose_*` 提议，对提议者私有；publish 只走 human 通道，发布后工作区可见。

**CapabilityGrant**：`active → revoked | expired`。一个 Principal 对同一范围（`resource_type` × `resource_id`）同时只有一条 `active` 授权（遗留 647，数据库唯一约束兜底）：再授予已持有的范围返回那条授权、不新增行；撤销或过期之后再授予，才是一条新授权。

**ConnectionRequest**（连接请求卡片，§5.1.4「建立」）：`requested → completed | cancelled`，两个都是终态。

GoalRun、PlanRevision、StepRun、规划轮、验收检查、ChangeSegment、AdminProposalSegment、Trigger、TriggerRevision、Attachment 的状态机见 §5.10.5。

### 5.6 认知状态与可见性

- `epistemic_status`：`observed`（系统 API 直接读取，采集器）/ `extracted`（NLP / LLM 抽取）/ `inferred`（agent 推理）/ `asserted`（人工）/ `verified` / `contradicted`；`confidence` 是独立的连续值。检索给 agent 的上下文必须带状态；高影响 ActionType 可要求依赖 Fact 为 `verified`。
- **证据与人工确认**（2026-09-27 维护者决定，遗留 89）：`verify_fact` 要求 Fact 已有 Evidence（§5.3 第 6 条）。Evidence 有两类，按 `kind` 区分、永不混用：**机器证据**（Worker 结果契约的 `evidence[]`：命令输出、文档摘录、门结果，`kind` 由写入方命名）与 **人工确认**（保留 `kind = human_attestation`）。人工确认只能由人在 human 通道经 `attest_fact` 写入——谁（调用者本人的 human Principal，不取自请求体）、何时、必填说明、可选 http(s) 链接——记在它自己的 `epistemic.human_attestation` Activity 下并审计；Handle 通道、service Principal 与 Worker 结果契约都写不出这个 kind。`explain` 把它单列为 `fact.humanAttestations`，控制台溯源标「人工确认」。只有人工确认的 Fact 也可以被验证：验证记录的是"某人凭自己的确认把它提升为已验证"，溯源链如实显示这一点，而不是把人的话当成观测。
- **可见性**：Source 带 `visibility`，Fact 与 Decision 继承。会话派生内容（Chat、Turn、Worker 会话转录）默认 `private` 给 `on_behalf_of` 的用户；Worker 经结果契约写回的 Fact 是工作区知识，默认 `workspace`（2026-09-10 产品决定：转录另作私有 Source，挂在自己的 Activity 上，不影响结果 Fact 的可见性）；晋升为 `workspace` 是 human 通道的受治理转移，产生 Decision。两个死角的规则：私有 Fact 与工作区 Fact 冲突时，Conflict 只对私有一方可见；agent 提议的本体 / WorkerDefinition 草稿对提议者私有，发布后可见。

### 5.7 三模型分离

同 v0.1：World / Epistemic / Governance 共享存储、语义分开。

### 5.8 用户隔离模型（分权的具体形态）

三层：Workspace 是数据边界（RLS）；Principal 与角色是权力边界；Capability 与 Handle 是执行边界。两条横切：代行（I13）与可见性（§5.6）。

| 事项 | 规则 |
|------|------|
| 入口 agent | 每用户一个实例，不共用；能力上限固定（§5.1.4）。共用一个常驻代理按对话切换 Handle 是混淆代理风险 |
| 审批 | 角色 `operator` 只是进队列；能批哪条由 capability 范围决定（I14）；门（gatekeeper）授权也算该门上任意动作的范围，所以把一个门授权给 operator+ 即让他成为该门所有动作的审批者，控制台在授权、系统卡片与撤销处明示（D-13 / R-39，暂不拆分两种权限）；`blast_radius=high` 默认 `requester_can_approve=false`，工作区可覆盖；`high` 或 Operation `auto_approvable:false`（含未发布、I17）的请求只能由人（`kind=human` 的 Principal）批准或拒绝，service Principal 的 API key 被拒（403）；更低级别 service 也可决定，权力等同一条自动批准规则，决策记为该 service（R-17 / D-06，`governance/approval/decide.ts`） |
| 凭证 | 共享凭证（docker、RouterOS）谁能用由授权决定；ConnectedAccount（GitHub、Slack、OA）按 `on_behalf_of` 取用；两种都只在 Gatekeeper 内，基类现在就区分；S2 实现共享凭证与静态录入的个人凭证，OAuth 流程 P5 |
| 身份配置 | 身份提供方、超级管理员在环境变量层，不进 API；`owner` 不能放宽登录 |
| 授权数据 | 不用图里 agent 可写的 `owned_by` / `member_of` 边做授权；需要关系型授权时用 OpenFGA / SpiceDB，元组只允许 human 通道写 |
| 不做 | 每用户一个数据库；自建 IdP |

### 5.9 术语表（2026-12-22 对照 main）

同一个概念在代码里、控制台上、对外说法里各叫什么。「代码里的名字」指 `packages/shared` 里的类型或枚举；那里没有同名类型的，写明它在哪。新写文档、提示词按「对外的说法」一列，不另造词。控制台上用哪个词以 `packages/web/src/terminology.ts` 为准（`terminology.guard.test.ts` 检查），本表和它不一致时改本表。

| 概念 | 代码里的名字 | 对外的说法 | 不这样叫，以及边界 |
|------|------------|-----------|------------------|
| 对话框所在的一层 | 入口 agent（`entry` 模式）、`Chat`、`Turn` | 入口层 | 不叫「Observation 层」：Observation 是认知模型里的一条观察记录（§5.1.3） |
| 可重复的流程 | `Procedure`，步骤四种：`worker`、`operation`、`approval`、`verify` | 流程（向外解释时：相当于 workflow 的模板） | 不把它当成能自己运行的 Workflow：代码里没有 Workflow 实体，也没有 Workflow 引擎；流程是计划的模板，执行的是目标 |
| 一次多步的执行 | `GoalRun` + `PlanRevision` + `StepRun`；线上是 `GoalDetailWire`、`GoalPlan`、`PlanStep` | 目标（目标和它的计划） | 不把 Goal 改名为 Workflow：它带验收语义，改名牵动 schema、线上契约、控制台与审计 |
| 推进 | 推进器（advancer），内核 `application/goal` 里的一段不调模型的确定性逻辑，不是一种主体，shared 里没有类型 | 推进器按人确认过的计划推进 | 不说「入口指挥 Worker」。写计划的是入口 agent 与规划器，推进器不写计划 |
| 写修订的 Worker | 规划器：`TaskPurpose = 'planning'` 的 Task、规划轮（`PlanningRoundKind`、`PlanningRoundStatus`）、许可 `GoalPlannerMode`（`propose` / `apply_minor`） | 规划器 | 不是推进器。它只提修订，不能观察、不能发动作、不能起 Worker（I-PL1） |
| 执行者 | `WorkerDefinition`（模板）、`Task`（一次委派）、`WorkerRun`（一次运行） | Worker | 不说「静态 workers」 |
| 这一次想要的 Worker 组合 | `WorkerSpec` | Worker 组合 | WorkerDefinition 是发布过的模板；WorkerSpec 是规划者这一步想要的组合；实际跑的是下一行 |
| 目标里一步的一次尝试实际生效的配置 | 运行配置快照：内核里的 `RunConfigSnapshot` 类型，存在 `tasks.run_config_snapshot`；shared 里没有同名类型 | 运行配置 | 只有目标步骤的尝试才有（数据库约束：有快照必有 `step_run_id`）；直接委派、规划器、评审者的 Task 没有。步骤重试读它，不重新解析；钉住的组件被弃用或吊销时这次尝试失败，不静默换新。直接委派重试时只沿用钉住的定义版本，Skill、镜像和定义没写的模型按当时重新解析 |
| 不经目标的一次委派 | 入口用 `invoke_worker` 建的顶层 Task（不属于任何 StepRun）；接续链 `TaskChainWire`、`ContinuationOfWire` | 直接委派，单步任务的捷径 | 不是目标的一步，没有计划、验收和人对计划的确认；门上的写照样走审批 |
| 到点自动发起 | `Trigger`、`TriggerRevision`、`TriggerRun` | 定时任务 | 不是「事件 → WorkerDefinition 的映射」。它只建 GoalRun |
| 门后外部系统里已有的一个流程 | 尚无。接入后它对平台就是一个 Operation | 静态 workflow | 不为它新建实体 |
| 本体里的动作声明 | `ActionTypeDefinition`（本体 YAML 的 `actionTypes`） | 动作类型 | 和下一行是两套词表：策略、审批、执行读的是 Operation，不是它。两者不一致时系统不报错。**现状的规则**：一律以 Operation 上的治理字段为准，ActionType 上的同名字段只是声明；要不要在发布时核对两者一致，协调线程 2026-12-22 已定：不核对（两者之间没有映射，也没有本体声明过 `actionTypes`），ActionType 上的治理字段是声明性的，守卫 `scripts/guards/action-type-declarative.mjs`（`ci:guards`）不许策略、审批、执行路径读它（理由与将来做映射的触发条件见 `procedure-steps-in-goals-design-2026-12-22.md` §21） |
| 门上一个可调用的接口 | `Operation`（接口清单的一行，带 `mode`、`blast_radius`、`auto_approvable` 等） | 动作 | 治理字段以它为准（I8、I17）。不是上一行「动作类型」的一种 |
| 验收条件的一项 | `AcceptanceCheck`，五种：`observe_predicate`、`observe_absent`、`fact_predicate`、`requester_confirm`、`review` | 验收检查 | 「平台检查」只指前三种（平台自己去观察）。执行者自报不是一种验收（I-G5） |
| 做完了没有，做对了没有 | 执行状态 `GoalRunStatus`；目标结果 `GoalOutcome`（`achieved` / `not_achieved` / `reported`）与依据 `GoalOutcomeBasis` | 执行状态、目标结果 | 两个分开记。`completed` 不等于达成；`reported` 是只读定时运行的「已汇报」，不判达成 |
| 达成之后请求人说它其实没达成 | `GoalRefutation`，原因 `GoalRefutationCause`；能力 `refute_goal`、`withdraw_goal_refutation` | 事后反证；按钮和记录里写「标为实际没达成」 | 不改目标结果，也不是一种目标结果：结论照旧是达成，旁边多一条记录。不是评测里草稿的判定 `refuted`（那是说草稿没有变好） |
| 目标最后交给请求人读的那份文本 | 计划里的 `deliverable`（`GoalDeliverable`：哪一步、它输出里的哪个字段） | 交付物 | 不是产物（`Artifact`，Worker 存下的文件）。它只说哪份输出是结果，不参与验收：有交付物不等于达成 |
| 一组变更按授权分段应用 | 变更计划（ChangePlan）的核心：干跑计划 + `ChangeSegment` + `ChangeItem`。代码里没有叫 ChangePlan 的类型或表，这个词只指这套核心 | 变更计划 | 一段只属于一个授权主体。来源目前两种：能力包安装、管理员提案 |
| 管理员 Agent 交给人的一份提案 | `AdminProposal`、`AdminProposalSegment` | 管理员提案 | 它是变更计划的一种来源，不是另一套应用机制：工作区段被应用时记成一条 ChangeSegment，平台段记在平台自己的段表里（§5.10.5） |
| 代码改动提议 | 尚无（`ChangeProposal` 只是方案里的名字，W5 的决策门没过） | — | 不要和上两行混用 |
| agent 起草、人发布、不经模型执行的一段确定性逻辑 | 尚无（方案 `agent-authored-programs-design-2026-12-31.md` 里叫 Program、ProgramVersion、ProgramRun，未实现） | 程序 | 不是平台代码，也不是上一行的代码改动提议；不叫「工具」（已指 pi 内置工具、门工具、MCP 工具）。不能充当验收检查 |
| 平台管理员的 agent | 会话种类 `admin_agent`、`ChatAgentKind`；能力上限是内核常量 `ADMIN_AGENT_CEILING_CAPABILITIES` | 管理员智能体 | 不是新的 Principal 种类：主体是那位管理员本人，靠会话种类区分 |
| 管理员 Agent 试东西的地方 | `workspaces.purpose = 'admin_trial'`、`AdminAgentTrialWorkspaceWire` | 试验工作区 | 普通工作区，没有特权；不是 2026-09 否决的「平台工作区」 |
| 可装卸的一组内容 | 能力包：`packs/<name>/<version>/pack.yaml`，线上 `Pack*`、`PackInstallStatus` | 能力包 | 「领域包」仍指一个本体族文件，是能力包的一种组件；「模块」是只含一个本体组件的能力包 |
| 草稿发布前的对比试跑 | `EvalSuite*`、`EvalCase*`、`EvalRun*`、`DraftEvaluation*` | 评测 | 对人全可见，对 agent 封闭（I-E4）。唯一的例外：提议者经 Handle 通道读得到自己草稿在开发集上的判定（`get_skill_draft_verdicts`），没有用例，也没有计数 |
| 提醒人去看一件事 | `Notification*`（`NotificationKind`、`NotificationSubjectType`） | 站内通知 | 是指向某个资源的提醒，不是事实，也不是审批本身 |
| 对话里上传的文件 | `Attachment*` | 附件 | 解析出的文字是不可信内容，不是 Fact；进图要另走抽取与人确认（未实现） |

**不变量的前缀**。各份方案各自编号，前缀在这里登记，新方案先查这张表，不重用已有前缀；接着已有编号往下编的，另加一行。`scripts/guards/domain-terms.mjs` 按这张表核对文档与代码里出现的编号，也核对术语表的类型名；不变量用表格逐条写、编号单独占第一格，守卫才看得出两份文档各定义了一组：

| 前缀 | 管什么 | 定义在哪 |
|------|-------|---------|
| I1–I19 | 平台基础 | 本文 §5.4 |
| I-S5-1–I-S5-3 | S5 新增的三条巡检：违反本体 domain / range 的 Link 计数、`observed` 的 Fact 必须指明 Observation、卡在 `queued` 的 Task | `archive/e-r-s1-s9/development-tasks.md`「S5 新增不变量」；I-S5-1 在本文 §5.4 的 I2 一行引用 |
| I-P1–I-P4 | 能力包 | `s10-evolution-plan-2026-10-04.md` §3.3 |
| I-E1–I-E4、I-N1 | 评测、非进化（I-N1 只有这一条） | `s10-evolution-plan-2026-10-04.md` §3.3 |
| I-G1–I-G9、I-AB1 | 目标级执行 | `goal-orchestration-and-admin-agent-plan-2026-10-16.md` §3.3、§4.6；本文 §5.10.4 有摘要 |
| I-G10–I-G16 | 目标里的操作步与审批步。审批步已由内核执行，入口已开（GO19a）；操作步的请求由数据库把关、定义钉在计划里，推进器执行它（GO19b-2），写出来的计划和规划器的修订都收（GO19b-4 第三片），从流程生成的计划还不收 | `procedure-steps-in-goals-design-2026-12-22.md` §6；本文 §5.10.4 有摘要 |
| I-G17–I-G20 | 事后反证 | `goal-refutation-design-2026-12-23.md` §3.2；本文 §5.10.4 有摘要 |
| I-A1–I-A8 | 管理员 Agent 与变更计划 | `goal-orchestration-and-admin-agent-plan-2026-10-16.md` §3.3 |
| I-PI1–I-PI8 | 管理员 Agent 建议装能力包 | `admin-agent-packs-design-2026-11-06.md` §3 |
| I-PL1–I-PL7 | 目标规划器 | 本文 §5.10.4 |
| I-BL1–I-BL5 | 验收检查的开工前基线（I-AB1 是它在「不存在」检查上的特例，编号不动）；§5.10.4 有摘要 | `pre-work-baseline-design-2026-12-23.md` |
| I-OC1–I-OC10 | 读数对照检查：一步报告的读数与平台自己的一次观察对照（方案，未实现） | `reading-compare-check-design-2026-12-31.md` §4.3 |
| I-PG1–I-PG8 | agent 起草的工作区程序：无环境权限、权限不放大、发布只走人、起草方不当裁判、无状态可重放、自动动作只减不增、血缘完整、总量有上限（方案，未实现） | `agent-authored-programs-design-2026-12-31.md` §6.2 |
| I-T1–I-T10 | 定时任务 | `console-backend-followup-design-2026-12-03.md` §5.7 |
| I-T11–I-T18 | 定时任务的公网主机清单（方案，未实现） | `trigger-public-hosts-design-2026-12-22.md` |
| I-NT1–I-NT5 | 站内通知：只有收件人能读写（I-NT1）；一个来源事件对一个收件人至多一行（I-NT2）；不含自由文本（I-NT3）；写入后只能标为已读（I-NT4）；不通知引起这次变化的本人（I-NT5） | 迁移 `linkage/0004_notifications.sql` 的头注释，那里写作 I-N1–I-N5 |
| I-AT1–I-AT10 | 附件 | `console-backend-followup-design-2026-12-03.md` §4.5 |
| I-AP1–I-AP7 | 附件解析服务 | `attachment-parser-design-2026-12-11.md` |
| I-X1–I-X17 | 附件抽取（未实现） | `attachment-extraction-design-2026-12-17.md` |
| I-GA1–I-GA5 | 自接入的门换地址 | 内核 `gate-address-change-handlers.ts` 的头注释 |
| I-R1–I-R6 | 脱敏边界 | `redaction-boundary-design-2026-11-27.md` |
| I-R7–I-R9 | 脱敏写入口：每个字符串都过读法（覆盖）、JSON 按段认、名字与标识分开（方案，未实现） | `redaction-write-entry-design-2027-01-01.md` §2 |
| I-DG1–I-DG8 | docker 门前面的代理：只放行七种请求、与门的客户端对得上、监听地址不写死、四个代理的形状、对象不归这一层；平台服务的日志点名才读、名单只有平台管理员能改、两份名单互不影响 | `docker-gate-proxy-design-2027-01-01.md` §2、§7.4 |
| I-M1–I-M13 | 入口记忆 | `e4-entry-memory-plan-2026-12-10.md` |
| I-H1–I-H2、I-F1–I-F6、I-Q1–I-Q5 | Handle 撤销与授权、步骤文件交接、动作资源冲突 | 只在代码注释与 `development-tasks.md` 的任务说明里，没有汇总表 |

迁移文件里还留着五组旧编号：已应用的迁移按校验和核对，连注释也不能改。读到时按下表换算，新的迁移只用新编号：

| 迁移里写的 | 是哪一条 | 在哪些迁移 |
|-----------|---------|-----------|
| I-P1–I-P6 | I-PL1–I-PL6 | `goal/0014`–`goal/0016` |
| I-P1–I-P7 | I-AP1–I-AP7 | `core/0069` |
| I-N1–I-N5（`CB7 I-N4` 也出现在触发器的报错里） | I-NT1–I-NT5 | `linkage/0004`–`linkage/0007`（`0008` 起用新编号） |
| I-A1–I-A5（`I-A3` 也出现在触发器的报错里） | I-GA1–I-GA5 | `core/0057`、`governance/0044` |
| I-G2、I-G3 | I-PI2、I-PI3 | `governance/0040` |

### 5.10 S10 / S11 之后的增量（2026-12-22 对照 main）

§5.1–§5.8 是 2026-09 的模型，下面是之后落地的部分。只写代码里有的；细节、理由与逐项验收在各方案文档，这里是摘要与索引。方案文档里与本节不一致的，以代码为准。

#### 5.10.1 概念

| 概念 | 属于 | 含义 | 边界 |
|------|------|------|------|
| **GoalRun** | Governance（执行） | 一个目标：目标陈述、验收检查、预算、请求人、当前计划版本、执行状态与目标结果 | Turn 是一轮对话；GoalRun 的寿命独立于对话与容器。一个 Turn 发起 0..1 个 |
| **PlanRevision** | Governance | 计划的一个不可变版本：步骤、依赖、每步的 Worker 来源与输入绑定、验收检查；记基于哪个版本、谁提的、谁接受的 | 不复用 Decision |
| **StepRun** | Governance | 计划里的一步：依赖、输入绑定、状态、尝试次数、失败分类；每次尝试一个 Task | Task 是一次委派，StepRun 跨 Task 保持身份。重试只在这一层 |
| **WorkerSpec / 运行配置快照** | Governance | 见 §5.9 | 组合不增权（I-G8） |
| **AcceptanceCheck** | Epistemic | 验收条件的一项，五种（§5.9）。目标级与步骤级各有 | 判定式由入口或规划器起草，请求人确认后才生效。一个例外：`apply_minor` 许可下，小修订给步骤新增的检查由平台代请求人接受（原有检查不能丢、不能改，I-PL3） |
| **交付物声明** | Governance | 计划的一项（0..1）：哪一步输出里的哪个字段，是这个目标最后交给请求人读的文本。提出和修订时对照那一步的输出约定检查：顶层字段、只能是文本、必填 | 属于计划，不属于步骤：改它不重做任何一步（I-G2）。平台不按字段名猜，没声明就是没有 |
| **不存在基线** | Epistemic | `observe_absent` 检查开工前平台先看一眼它在不在（`GoalAbsenceBaselineStatus`） | 没看到过它在，就不能拿「不存在」当达成（I-AB1） |
| **检查基线** | Epistemic | 目标级 `observe_predicate`、`fact_predicate` 检查开工前，平台按同一条规则先判一次（`GoalCheckBaselineStatus`）；检查用 `intent` 写明它期望什么：`change`（缺省，开工前应当不成立）或 `hold`（开工前就应当成立） | 记的是平台当时看到的，不是世界当时的样子：事实类读图谱，可能落后。看到的和期望不符，或没看成，目标在第一步之前暂停，由请求人决定。步骤自己的检查不取基线 |
| **规划轮 / 规划许可** | Governance | 一步失败而平台不会自己重试，或目标的验收没过时，平台按请求人给的许可起一个规划 Task 提修订。提议轮（`proposal`）：目标已暂停等决定，修订由请求人决定。自主轮（`autonomous`，许可 `apply_minor`）：目标继续跑，小修订由平台代请求人接受，大修订暂停等请求人 | 大小由平台的分类规则定，不听规划器自己说；验收没过只开提议轮（I-PL6） |
| **独立评审** | Epistemic | `review` 检查：平台运行的评审 Worker 按请求人确认过的评分标准打分，是否通过由内核按分数算 | 依据记 `reviewer_assessed`，不记成平台检查 |
| **先例** | Epistemic | 已结束的目标作为下一次规划的参考（`find_goal_precedents`） | 是参考，不是事实，也不是规则；`reported` 的不作正例；被事后反证的读成负面 |
| **事后反证（GoalRefutation）** | Epistemic | 请求人在目标记成达成之后说的一句话：它其实没达成。带原因分类与理由，可以撤回一次，撤回后可以再标（新的一行） | 不改 GoalRun 的任何一列；不是 Decision（那是结论的依据），也没有时限。只有请求人本人能标 |
| **步骤试用批准** | Governance | 计划里一步要用未发布的 Skill 草稿时，人逐步批准的一次试用 | 不等于发布 |
| **ChangeSegment / ChangeItem** | Governance | 变更计划的一段与其中一项。一段属于一个授权主体，绑定审阅时的内容摘要 | 一段行只在应用成功后才有（见 §5.10.5） |
| **AdminProposal / AdminProposalSegment** | Governance | 管理员 Agent 在试验工作区提交的提案，每个目标一段：工作区段，或平台段 | 平台段目前只有一种项：新建门实例 |
| **管理员 Agent、试验工作区** | 主体、World | 见 §5.9 | 能力上限只在代码里；它只能在试验工作区里启动 |
| **Trigger / TriggerRevision / TriggerRun** | Governance | 定时任务；它的定义的一个版本（时刻表、做什么、是否只读、每次预算），人改的当场确认，入口提议的等本人确认；它的一次到点记录（原因 `schedule` / `catch_up` / `manual`，结果 `started` / `skipped` / `failed`） | TriggerRun 只增不改 |
| **Notification** | 投影 | 站内通知：指向动作、任务、目标、检查点、工作区或定时任务的一条提醒 | 不承载决定 |
| **Attachment** | World（不可信输入） | 对话附件，带属主与工作区，只有属主能读内容 | 解析在独立的解析服务里做 |
| **能力包** | 平台元本体 | 版本化的一组组件：本体族、Skill、`worker` 型 WorkerDefinition | 包不带凭证、Grant、迁移或代码（I-P2、I-P3）。工作区装了哪一版是从组件当前状态算出来的，没有安装行 |
| **EvalSuite / EvalCase / EvalRun / DraftEvaluation** | Epistemic | 评测用例集、用例、一次运行、一份草稿的对比评测 | 存专用的 `eval_*` 表，只经 human 通道读；例外是提议者自己草稿的开发集判定（§5.9） |

#### 5.10.2 关系

- `GoalRun requested_by Principal`（人）；`GoalRun originated_in Turn`（0..1）；`GoalRun started_by Trigger`（0..1，经 TriggerRun）；`GoalRun current PlanRevision`（1）；`PlanRevision based_on PlanRevision`（0..1）。
- `StepRun introduced_in PlanRevision`；`StepRun superseded_in PlanRevision`（0..1）；`StepRun depends_on StepRun`（N:M，无环）。
- `Task executes StepRun`（N:1，带计划版本与尝试号）；步骤尝试的 `Task ran_with` 运行配置快照（1:1；不是步骤尝试的 Task 没有快照）；`ActionRequest raised_in StepRun`（经 Task）。
- `GoalRefutation refutes GoalRun`（一个目标同时至多一条未撤回的）；`GoalRefutation given_by`、`withdrawn_by` 目标的请求人。
- `AcceptanceCheck belongs_to GoalRun | StepRun`；`AcceptanceCheck confirmed_by` 人；平台执行检查时产生 Observation 作证据。
- `PlanRevision hands_over` 一步输出约定里的一个字段（0..1，`deliverable`）；流程的 `worker` 步可以声明自己的字段是交付物，一个流程至多一步，生成计划时落到计划上。
- `PlanRevision generated_from Procedure@version`（0..1，只在第一版，`fromProcedure`）；`Trigger pins Procedure@version`（`procedure` 动作）或 `WorkerDefinition@version`（`prompt` 动作）。
- `Trigger created_by Principal`（人）；`TriggerRevision revises Trigger`；`TriggerRun of Trigger`，`TriggerRun started GoalRun`（0..1）。
- `AdminProposal proposed_in` 试验工作区，`proposed_by` 管理员 Agent `on_behalf_of` 人；`AdminProposal contains AdminProposalSegment`；`AdminProposalSegment addressed_to` 工作区或平台，工作区段应用后 `recorded_as ChangeSegment`，平台段应用后记在平台的段表里。
- `ChangeSegment contains ChangeItem`；`ChangeSegment applied_by` 该段的有权者；`Object changed_by ChangeItem`（溯源，`ChangeProvenanceStatus`：变更计划核心之前或之外装的记 `provenance_unknown`）。
- `Attachment uploaded_by Principal`（人，即属主），`Attachment in Chat`；`Notification addressed_to Principal`（收件人），`Notification about` 一个资源。

#### 5.10.3 永不允许存在的关系（增量）

- 执行某一步的 Task 给同一目标的验收检查打分（执行者不是验收者）。
- 被修订移除的步骤、或已取消目标的步骤，提交新的外部动作，或它已批准未执行的动作被执行（I-G9）。唯一的例外：请求人修订时选了「让它跑完」并逐条放行的请求，步骤已被移除也照常审批和执行。
- 步骤 Handle 的范围超出请求人当时的入口范围与 Grant 的交集。
- 事后反证指向没有记成达成的目标，由请求人以外的人（所有者也不行）或任何 Handle 给出，或改动目标已有的结果。
- 已被修订移除或改动的步骤，它名下 Task 的迟到结果推进当前计划的步骤。
- 规划器观察、发动作、起 Worker，或它的输入里带验收检查观察到的值。
- 平台替人接受大修订，或替人解除人下的暂停或锁定。
- 变更计划、提案或能力包里带凭证值、Grant 或 Handle；一段跨两个授权主体。
- 管理员 Agent 持有 human 通道能力、平台范围的写能力或写平台代码的能力；它的提案修改约束它自己的定义、上限、策略或试验工作区授权。
- Trigger 直接起 Turn、Task 或 Worker；Handle 通道让一个 Trigger 生效；Trigger 保存凭证或 Handle；定时任务发起的运行直接访问公网。
- 评测运行碰任何真实门；agent 经 Handle 通道读评测用例内容与判定规则。

#### 5.10.4 不变量（摘要，全文在出处）

目标级执行（出处：S11 方案 §3.3）：

| # | 不变量 | 机制 |
|---|-------|------|
| I-G1 | 一步的每次尝试至多一个 Task | `tasks (step_run_id, attempt)` 唯一；推进器建的 Task 关掉 Task 内重试 |
| I-G2 | 只有当前计划里的步骤能被推进；被修订移除或改动的步骤，它的 Task 结果只记录、不改变步骤状态 | 推进时看两件事：步骤有没有被移除，它的计划条目和当前版本里的是否相同（`advance.ts` 的 `inCurrentPlan`）。修订没动的步骤，旧版本下起的 Task 照常推进它 |
| I-G3 | 修订基于当前版本，无环、引用可解析、在预算内 | 修订校验；基线不是当前版本即拒绝 |
| I-G4 | 同一步内同一业务动作至多执行一次；结果不明的先核对 | 步骤范围的去重键；`outcome_unknown` 先核对再放行 |
| I-G5 | `achieved` 只能来自平台观察、独立评审或请求人本人确认，执行者自报与入口自报都不行 | 依据随结果一起记，数据库与检查器按依据表守 |
| I-G6 | 花费、步骤数、修订次数、时长不超预算；超出是暂停，不是失败 | 推进前检查。步骤数是各步骤尝试次数之和，审批步也算；token 预算不拦不花 token 的步骤 |
| I-G7 | 每一步开始时按请求人当时的授权铸 Handle；授权缩小后不再开新步骤 | 现算入口范围再求交集；`authority_lost` 暂停 |
| I-G8 | WorkerSpec 组合不增权 | 准入函数，拒绝或转审批 |
| I-G9 | 只有当前计划、未取消目标的步骤能产生外部动作 | 三样：`request_action` 入口锁住 StepRun 检查；取消或修订步骤的同一事务里把它未开始的请求改成 `withdrawn`；数据库不许已撤回的请求再动。执行那一侧不另查 |
| I-AB1 | 「不存在」检查只能在比基线更晚的观察上通过，且基线看到过它在 | 数据库触发器加 I-G5 检查器 |

检查基线（出处：`pre-work-baseline-design-2026-12-23.md` §3.3）：期望变化的检查，只有同一条检查最新的已结算基线是「不成立」、且早于证据时才能通过（I-BL1）；要求保持的，那条基线要是「成立」（I-BL2）——由 `goal_acceptance_checks_baseline` 触发器守，I-G5 检查器有一条计数；计划里有能动手的步骤、又有目标级平台检查时，至少一条检查期望变化，提出、修订、从流程生成时都查（I-BL3，`validatePlan`）；没有任何一步开始过的目标不能由人用 `end_goal` 以 `achieved` 结束，审批步不算开始过；只有检查点的计划，检查通过或请求人确认后照常达成（I-BL4，`endGoalRun`）；目标取不取基线（`goal_runs.baselines_required`）只由确认写一次，早先版本确认的目标没有这个标记，前两条不管它们（I-BL5，`goal_runs_status_guard`）。

审批步（出处：`procedure-steps-in-goals-design-2026-12-22.md` §6）：只有 Worker 步有 Task，`step_runs.kind` 由触发器按计划条目写、之后不可变，给别的步骤建 Task 由数据库拒绝（I-G10）；审批步只随它这次尝试的 StepApproval 动：批准才成功，被拒或到期才失败，决定的必须是当时有权的在用成员，凭本人写明这个目标的 Decision，到期时间过了不再收（I-G15）——由 `step_approvals_guard`、`step_runs_approval_guard`、`step_runs_withdraw_approval` 三个触发器守，巡检各有计数。谁持有那个门的范围由决定那一刻的能力判断（I14），数据库不重算。

操作步（出处同上，§12「GO19b-2」两片）：由推进器以平台的来源、在请求人的授权锁下调和 `request_action` 同一个函数建请求，没有 Worker。写出来的计划（`propose_goal`、`revise_goal`）和规划器的修订收它，从流程生成的计划还不收；规划器新增、改动或去掉一个操作步一律是大修订，等请求人决定。平台发起的 ActionRequest 只能是某个目标的请求人名下、正在跑且不是只读的目标里、正要开始的那个操作步的那一次尝试，且门、Operation 与定义摘要就是计划条目写的（I-G11、I-G13，`action_requests_platform_guard` 触发器加来源的 CHECK）；每次尝试至多一条（I-G12，部分唯一索引）；操作步开始时记下它用的请求，那条请求没跑成就不能成功（`step_runs_operation_guard`）。计划条目里的摘要由内核写（`validatePlan`），修订里原样保留的条目不重钉。从流程生成的计划带的是那个流程版本发布时的定义（`procedures.pinned_operations`，只在发布时写、之后不可变）；现在发布的已经不是它，计划就被拒，到点的定时任务记 `operation_changed`，直到流程发布新版本。

事后反证（出处：`goal-refutation-design-2026-12-23.md` §3.2）：反证不改结论，只能指向记成达成的目标（I-G17）；只由请求人本人经人工通道给出和撤回（I-G18）；只增，给出后不可改不可删，只能撤回一次，同一目标同时至多一条未撤回的（I-G19）——这三条由 `goal_refutations_guard` 触发器与部分唯一索引守，巡检各有一条计数；凡是把目标结果当「做成了」来用的读取都穿过未撤回的反证（I-G20）：先例读成负面，达成率、`find_workers` 与 `find_procedures` 的提示、组合候选按请求人的「没达成」计，用量统计另给 `refuted` 个数；读目标结果的内核文件都登记在 `scripts/guards/goal-outcome-readers-baseline.json`，由守卫核对。

目标规划器（I-PL1–I-PL7）：

| # | 不变量 | 机制 |
|---|-------|------|
| I-PL1 | 规划器不能执行：它的 Handle 是封闭的四项（读自己的 Task、列允许的 Operation、交结果、上报自己这次运行的工具调用），不带任何门；交回的修订在内核校验并有人或平台决定之前不产生任何效果 | Handle 范围（`PLANNER_HANDLE_CAPABILITIES`）；报告 schema 不含动作；容器没有出网 |
| I-PL2 | 规划器提的修订照样过 I-G3、计划校验与修订次数上限 | 同一条修订路径 |
| I-PL3 | 修订是大是小由平台的规则判，不听规划器说；大修订只有请求人能接受。算大修订的：目标级验收检查有任何改动；未结束的步骤上已声明的检查被丢掉或改动（挪到新步骤、给步骤新增检查不算）；新增或改动的步骤能执行动作；声明了新的门；准入要人介入；会停掉正在跑的工作；能力判不出来；交付物换成了别的步骤或字段（漏写交付物的报告会被退回重写）。规划器动不了预算 | 修订分类函数（`goal/revision-class.ts`）；规划器输出里没有预算字段 |
| I-PL4 | 一个规划轮属于一次暂停（自主轮属于那一段运行）：人先动了或计划已被修订，这一轮作废，迟到的结果只记录不生效 | 规划轮行绑它的判断点与基线版本；离开时置 `abandoned` |
| I-PL5 | 平台从不替人解除人下的暂停或锁定 | 恢复与解除锁定的能力只在 human 通道 |
| I-PL6 | 验收没过之后的规划轮只能是提议轮 | 数据库约束 |
| I-PL7 | 规划器的输入里没有验收检查观察到的值，只有哪项检查没过和原因代码。已成功步骤的输出在输入里（每步有长度上限的预览），那是 Worker 写的 | 输入构造函数与测试 |

管理员 Agent 与变更计划（I-A1–I-A8，出处同上）：它只提议不授权（I-A1）；上限只在代码里（I-A2）；权力随人，每次调用查那位管理员当时还是不是平台管理员（I-A3）；证明不了「不扩大授权」的项逐项人工确认（I-A4）；变更计划不含凭证（I-A5）；探索只在试验工作区（I-A6）；起草者种类与批准人分开记（I-A7）；应用的必须是人审过的那一份，摘要对不上即拒绝（I-A8）。

定时任务（I-T1–I-T10，出处：控制台后端跟进方案 §5.7）：生效的每一步只经人工通道且是本人（I-T1）；每次运行以创建人当时的授权为上限（I-T2）；不新增任何批准路径，只读运行里执行类请求直接被拒（I-T3）；激活是对「做什么、每次预算、以谁的名义」的长期确认，改了任何一项要本人重新确认（I-T4）；同一个 Trigger 同时至多一次运行（I-T5）；一个计划时刻至多发起一次（I-T6）；停机错过的不成批补跑（I-T7）；每次运行有预算，工作区每日成本上限非空才能激活（I-T8）；每次运行可追溯到人（I-T9）；定时任务发起的运行不能直接访问公网，经门访问已接入的系统和模型调用照常（I-T10；允许本人在激活时确认一组域名是遗留 1154，未实现）。I-T4 是对「计划由请求人逐次确认」唯一放开的口子。

能力包与评测（I-P1–I-P4、I-E1–I-E4、I-N1，出处：S10 方案 §3.3）不在这里重复。

#### 5.10.5 状态机

转移表都在 `packages/shared/src/transitions.ts`；下面是读法，不是另一份定义。

**GoalRun**（执行状态与目标结果分开）：

```
proposed ──confirm（人：计划 + 验收检查 + 预算）──▶ running ⇄ paused
proposed ──reject──▶ cancelled
running ──verify──▶ verifying ──complete──▶ completed        验收没过：verifying ──pause──▶ paused(needs_decision)
running ──report──▶ completed(reported)                       只读的定时运行，不判达成
paused ──complete（请求人 end_goal：按未达成结束；或越过没过的检查记达成，依据 requester，被越过的检查逐项列出）──▶ completed
verifying ──complete（请求人 end_goal：按未达成结束）──▶ completed(not_achieved)
running | paused | verifying ──cancel──▶ cancelling ──▶ cancelled
任意非终态 ──fail──▶ failed
```

终态 `completed`、`cancelled`、`failed`。事后反证不是一次转移：目标仍是 `completed`、结果仍是 `achieved`。请求人用 `end_goal` 越过检查记达成时，被越过的每一项写进 Decision、审计与目标的 `overriddenChecks`，这是 I-G5「请求人本人确认」的一种形态，不是平台验收通过。暂停带原因：`requested`、`budget_exhausted`、`no_progress`、`authority_lost`、`needs_decision`、`awaiting_reconcile`、`model_refused`。目标结果 `achieved` / `not_achieved` / `reported`，前两个带依据 `verified_by_check` / `requester` / `reviewer_assessed`。取消时还有残留的 Task 或执行中的动作，记 `cleanupPending` 并逐条列出，不是另一个状态。

**GoalRefutation**：给出即生效，`生效 → 已撤回`（终态，盖在同一行上：谁、什么时候、可选说明）。没有状态列，由 `withdrawn_at` 读出。

**PlanRevision**：`proposed → accepted | rejected`，不可变；接受者记 `person` 或 `platform`（后者只在 `apply_minor` 许可下的小修订）。

**StepRun**：`pending → ready → running ⇄ waiting → succeeded | failed`；`failed → ready`（可重试且次数未满，或请求人恢复目标时点名重做这一步）；`running | waiting → ready`（接续：同一步换一个 Task 接着做）；未结束的可 `superseded`（被修订移除）或 `cancelled`；`pending | ready → skipped`。等待带原因：`approval`、`reconcile`、`external`、`acceptance`、`acceptance_unavailable`、`step_approval`。失败带分类：`transient`、`authority_lost`、`contract_violation`、`verification_failed`、`outcome_unknown`、`action_refused`、`not_approved`。`step_approval` 与 `not_approved` 只属于审批步（GO19a，见下面的 StepApproval）；`not_approved` 不自动重试，只有请求人点名重做才再问一次。

**StepApproval**（GO19a，审批步的一次询问，表 `step_approvals`）：`pending → approved | rejected | expired | withdrawn`，四个都是终态，再问一次是新的一行、步骤新的一次尝试。它只让计划往下走，不批准任何动作。推进器开始审批步时建它并让步骤 `waiting(step_approval)`；有权的人用 `decide_step_approval` 回答，带上他读到的那张卡片的摘要，卡片变了就不生效；被拒时步骤 `failed(not_approved)`，运行中的目标同一事务暂停。到期只由推进器转移，步骤随之 `failed(not_approved)`；步骤被取消或被修订移除时同一事务撤回。请求人只收到三种结束的通知（`NotifiedStepApprovalStatus`：批准、拒绝、过期），撤回是自己取消或修订的结果，不再通知。

**规划轮**：`running → proposed | applied | no_revision | failed | abandoned`。五个都是终态；数据库由 `goal` 模块的触发器守。

**ChangeSegment**：`applied → verified | verification_failed`，两者可互转；三者都可 `rolled_back`（终态）。**现状**：段行在应用成功的同一事务里才写入，应用之前的阶段（干跑、审阅、摘要比对）不落成状态；S11 方案 §3.4 画的 `draft → submitted → validated → approved → applying` 没有实现成状态。

平台段应用后记在平台自己的段表里（`PlatformChangeSegmentStatus`：`applied → rolled_back`），不进任何工作区的 ChangeSegment。

**验收检查的一次执行**（`GoalAcceptanceCheckStatus`）：`pending → passed | failed | unavailable | superseded`，四个都是终态，再查一次是新的一行；数据库由 `goal` 模块的触发器守。

**AdminProposalSegment**：`proposed → applied | rejected | withdrawn`，`applied → rolled_back`。整份提案的状态由各段派生（`proposed` / `partially_applied` / `applied` / `closed`），部分应用是合法状态。

**Trigger**：`proposed → active | discarded`；`active ⇄ paused`；`active → ended`；`active | paused | ended → deleted`。只有 `active` 的会被调度。`proposed` 是入口经 `propose_trigger` 留下的提议，本人在人工通道确认才生效。

**TriggerRevision**：`proposed → confirmed | rejected | expired`。

**Attachment**：`processing → ready | rejected | failed`；`ready → removed | expired`。

#### 5.10.6 目标里有、代码里还没有的

| 项 | 现状 | 出处 |
|----|------|------|
| Procedure 的 `operation` 步与 `approval` 步进目标（GO19） | 带这两种步骤的 Procedure 生成不了计划 | 路线图 §7；方案 `procedure-steps-in-goals-design-2026-12-22.md`（分叉已定，2026-12-23 起分批实现；写出来的计划两种步骤都收、都执行；从流程生成的计划还不收，等 GO19b-4 最后一片） |
| 事件触发的 Trigger、入站事件 | 只有到点触发 | 同上 |
| 系统强制「多步必须走目标」 | 只是入口提示词里的规则；先出读数（AN5） | 同上 |
| GoalRun、Trigger 投影进图 | 没有；它们在 `goal` 模块的表里（§4） | 同上 |
| 管理员 Agent 的代码层（ChangeProposal） | 没有；W5 的决策门没过 | S11 方案 §5.5 |
| 平台段的其他项种类 | 只有新建门实例 | S11 方案 §5.4 |
| 能力包卸载；评测阈值由 owner 设置 | 没有对应能力；评测阈值是代码常量 | S10 方案 §6.4、§5.6 |
| 附件内容抽取进图（AT6） | 设计已定，实现排在主机实战之后 | `attachment-extraction-design-2026-12-17.md` |
| 模型路由 | 没有分档路由；模型允许集合已在 llm-proxy 这个执行点核对 | 路线图 §7 |

---

## 6. 目标架构

```mermaid
flowchart TB
  subgraph Edge[入口]
    B[浏览器: Web 中台]
    CC[Claude Code / Codex / 本机 pi<br/>via MCP]
  end
  CADDY[caddy<br/>TLS · 静态 Web · 反代 /api /ws /mcp /llm /explorer]
  subgraph Kernel[kernel（Node，模块化单体，唯一真源 + 唯一收口）]
    GW[gateway<br/>human 通道 / Handle 通道]
    CHAT[chat<br/>WS RPC · 流事件 · 审批卡片]
    ONT[ontology + 平台元本体]
    GRAPH[graph store<br/>双时态 · 溯源]
    EPI[epistemic<br/>Activity / Turn / Decision / Conflict / explain]
    POL[policy]
    AQ[approval queue]
    CAP[capability / Handle]
    TASK[task / invoke_worker]
    AUD[audit]
    MCP[MCP gateway]
    EXP[Explorer 契约<br/>Graph / Decision / Lineage]
  end
  subgraph Host[每用户入口容器（agent-host 只做事件桥）]
    E1[user A 入口容器: pi]
    E2[user B 入口容器: pi]
  end
  LLMP[llm-proxy<br/>按 provider 透传 · 持 provider key]
  EGRESS[egress-proxy<br/>公网放行 · 内网拒绝 · 记录域名]
  subgraph Workers[worker-supervisor + 一次性 pi Worker 容器]
    W1[Worker run]
  end
  subgraph GKs[Gatekeeper：通用传输种类 + 接入包]
    GD[docker（cli 预置清单）]
    GR[ragflow（http 实例）]
    GS[http / mcp / cli / ssh 通用基类（S2）]
  end
  PG[(Postgres 17)]
  MODELS[外部 LLM provider]
  B --> CADDY --> GW
  CC --> CADDY
  GW --> CHAT & ONT & GRAPH & EPI & POL & AQ & CAP & TASK & AUD & MCP & EXP
  CHAT <--> Host
  Host -->|capability calls| GW
  TASK --> Workers
  W1 -->|capability calls| GW
  Host & W1 -->|llm| LLMP --> MODELS
  Host & W1 -->|公网| EGRESS
  LLMP -->|usage| GW
  AQ --> GD & GR & GS
  Kernel --> PG
```

分层：浏览器只与 caddy 通信；caddy 是唯一公网面（TLS）；内核是唯一真源与收口，进程内零外部凭证；入口容器与 Worker 只能到内核、`llm-proxy` 与出网代理；Gatekeeper 只被内核访问；Postgres 只对内核开放。

---

## 7. 核心模块

### 7.1 内核（kernel）模块

| 模块 | 职责 | 状态归属 |
|------|------|---------|
| gateway | 两类通道认证；解析 (principal, session, on_behalf_of, actor_runtime, capability, target)；限流；审计入口 | 无 |
| chat | Chat / Turn 持久化；WS RPC（§9.4）；把宿主转发的 pi 事件变成流事件推给该用户；把待审批与任务状态作为卡片推送 | Chat / Message |
| ontology | OntologyVersion 生命周期；类型校验；JSON Schema 投影；平台元本体 | 类型、WorkerDefinition、Gatekeeper、Capability 对象 |
| graph | Object / Link / Fact 写入与查询；`traverse` / `search` / `list_facts` / `graph_overview` / `state_at`；`find_operations` / `find_workers` / `find_procedures` | Object / Link |
| epistemic | Activity / Observation / Evidence / Conflict / Decision；`explain`；可见性 | 同名对象 |
| policy | 数据化规则；`evaluate`；双信号；`requester_can_approve` | Policy |
| approval | ActionRequest 状态机；drain（每 Gatekeeper 单飞、升序、遇 pending 或 executing 停——串行是保证）；`approve` 同事务写 Approval Decision | ActionRequest |
| capability | Grant；Handle 签发 / 验证 / 撤销 / 衰减；`on_behalf_of` | Grant / Handle |
| task | Task / WorkerRun；`invoke_worker`；调用 supervisor；崩溃回队；超时 | Task / WorkerRun |
| host-bridge | `AgentRuntime` 接口（`start / prompt / stop` + 平台事件词表）与 agent-host 的内部 RPC；把 pi 事件翻译为平台事件后发布 | 无 |
| connections | `request_connection` 卡片、门实例注册、清单导入草稿、`connect_gatekeeper` 授权；写平台元本体 | Gatekeeper 实例、连接请求 |
| gatekeeper-registry | `describe_operations` 缓存；健康 | 元数据 |
| llm-usage | 接收 `llm-proxy` 上报的用量，按 Task / Turn 记账（入口 agent 后台的记忆学习不归 Turn，以 `purpose` 单列，照常计入每日上限）；配额判定（I18）；provider 配置的发布 | LlmUsage / Quota |
| mcp | MCP TS SDK；工具 = capability 投影；Semantica 工具名契约 | 无 |
| explorer-contract | 实现 Semantica Explorer 的 Graph / Decision / Lineage 端点（§9.5） | 无 |
| audit | append-only；`reconstruct`；PROV-O 导出 | AuditRecord |
| codegraph | 联邦 `.codegraph/` SQLite（P4） | `implemented_by` |

上表是 2026-09 的模块划分，之后模块有拆分与改名，以 `packages/kernel/src` 下各模块的 `index.ts` 为准。S10 / S11 之后新增的应用层模块（现状，2026-12-22）：

| 模块 | 职责 | 状态归属 |
|------|------|---------|
| goal | 目标级执行：提议与确认、计划校验与修订、推进器、验收与不存在基线、规划轮、独立评审、先例、从 Procedure 生成计划（§5.10） | GoalRun / PlanRevision / StepRun 及其验收、规划、评审表（`migrations/goal/`） |
| trigger | 定时任务：时刻表解析、到点建目标、补跑与跳过、入口的提议与本人确认 | Trigger / TriggerRevision / TriggerRun（表在 `migrations/goal/`） |
| change-plan | 变更计划的核心：干跑、白名单分类、摘要、单事务应用、验证、回滚、溯源 | ChangeSegment / ChangeItem |
| admin-agent | 管理员 Agent 的会话、试验工作区、管理员提案 | AdminProposal / AdminProposalSegment |
| packs | 能力包：清单与注册表、安装预览与安装（一段工作区变更）、安装状态的推导 | 无安装行，状态由组件推导 |
| eval、eval-session、eval-seal | 评测用例集与运行、评测 Task 的封闭会话、评测内容不外泄给 agent 的封条 | `eval_*` 表 |
| attachment | 对话附件的存取、限额、保留期；解析交给独立的解析服务 | Attachment |
| linkage | 对话与 Task、审批、目标的联动卡片；站内通知 | 系统消息、Notification |

### 7.2 每用户一个常驻入口容器，agent-host 只做事件桥

- **形态**：入口 agent 与 Worker 用同一个镜像（§7.3）。每个用户一个常驻容器，`NEXTTIME_MODE=entry`，挂载该用户的持久工作目录 `${NEXTTIME_DATA}/workspaces/<uid>/`（含 pi 的 `--session-dir` 与 `PI_CODING_AGENT_DIR`）。容器里跑 `pi --mode rpc`，`--system-prompt` 来自该用户入口 WorkerDefinition 的已发布版本，`-e platform-extension`，**内置工具全开**（read / write / edit / bash / grep / find / ls）。
- **agent-host**：一个 Node 服务，只负责：向 supervisor 申请 / 停止入口容器、向内核申请入口 Handle、把容器 stdout 的 JSONL 事件（`message_update` / `tool_execution_*` / `agent_end`）桥到内核 `host-bridge` → chat → 该用户的 WS，以及把 `prompt` / `stop` 写回。`extension_ui_request` 子协议承接需要用户即时回答的交互。
- **I15** 由容器边界成立：该目录只挂给这个用户的入口容器。
- **连续性规则（真源）**：对话、Turn、决策、任务在 Postgres；pi 的上下文在它的 JSONL 会话目录；两者以 `turn_id` 关联（扩展每轮把 `turn_id` 写入会话条目）。容器崩溃或重启后以同一目录重拉，pi 从 JSONL 恢复；内核侧未完成的 Turn 标 `interrupted`，下一轮 `context` 注入「上轮中断」。**容器是缓存，不是真源。**
- **资源**：cgroup 上限；空闲超时停容器，下次对话再拉起（冷启动数秒）。
- **不做**：不用 pi `packages/server`；不在宿主进程内用 SDK 托管多用户；不在共享进程里跑用户的 pi。

### 7.3 agent 运行时（入口与 Worker 同一镜像）

- **镜像**：`node:24-bookworm-slim` + pi 1.11.0（`deploy/worker-runtime/pi/` 锁文件钉死整棵依赖树）+ 平台扩展 + 常用工具链（git、curl、python3、pip、build-essential、ripgrep、fd）；非 root；根文件系统只读，工作目录与 `/tmp` 可写；`runsc`。
- **真实工作环境（默认全开、只记录）**：读写自己的工作目录；跑 bash / python / node；装包（pip / npm / apt 经代理）；抓公网（HTTP / HTTPS、公开仓库 clone；评测、规划、评审和定时任务发起的运行不能，见 §5.4 I10 的例外）；调模型（经 `llm-proxy`）；观察图。**只有经门去动有凭证的系统才受策略与审批。**
- **出网**：容器没有直接路由；`HTTP_PROXY` / `HTTPS_PROXY` 指向出网代理（§7.9）。
- **启动**：Worker 由 supervisor 一次性运行 `pi --mode rpc`（或 pi subagent 示例同款的 `--mode json -p`）；env 只注入 `KERNEL_URL / KERNEL_LLM_URL / CAPABILITY_HANDLE / TASK_ID / WORKSPACE_ID / WORKER_RUN_ID / NEXTTIME_MODE / HTTP(S)_PROXY`；**不继承宿主 env**。`CAPABILITY_HANDLE` 只是固定标记 `source-bound`（`models.json` 用它作 provider key 模板），WorkerRun 的 Handle 本身按容器地址绑定，不进容器（I19，§11「agent 容器」）。Task 工作目录 `${NEXTTIME_DATA}/workspaces/tasks/<task_id>/` 挂载，Task 结束后保留为 artifact，按保留策略清理。
- **结果契约**：Worker 结束时返回结构化结果 `{summary, findings, facts_to_assert[], evidence[], artifacts[], proposed_skill?, proposed_operations?}`；内核把 `facts_to_assert` 以 `inferred` 状态写入、把证据挂到 Activity、把提议存为草稿。会话 JSONL 回流为私有 Source。

### 7.4 平台扩展（唯一的共享 TS 扩展，四种模式）

`NEXTTIME_MODE` 决定行为：

| 模式 | 运行处 | 注册的工具 | 注入的上下文 | 会话回传 |
|------|--------|-----------|---------------|---------|
| `entry` | 每用户入口容器 | 图的 observe 组（含 `get_task`）、Handle 内各门的 **observe 类 Operation**（投影为 `<gate>.<op>` 工具）、`find_operations` / `find_workers` / `find_procedures`、`invoke_worker`、`request_connection`、`record_decision`、`propose_*`；与 §5.1.4 能力上限一致；S1 只注册图的 observe 组 | 该用户的待审批、进行中的 Task、图概览（按关系类型的事实计数）、最近记录的 Fact、先例（目前恒为空，`gateway/handlers.ts` 的 `precedents: []`）；不含门与 Procedure 摘要，入口 agent 用 `find_operations` / `find_procedures` 现查 | 每轮回传 Turn 与决策 |
| `worker` | Worker 容器 | 门的 Operation（observe 经 `observe_operation` 直接调、不看门范围，§11"门上的观察"；execute 经 `request_action`、限 Handle 内的门）、`report_result`（事实与提议经结果契约的 `factsToAssert` / `proposedSkill` / `proposedOperations` 交回，不注册独立的 `assert_fact` / `propose_*` 工具；声明的能力清单——步骤的 `spec.capabilities`，没有则取 WorkerDefinition 的——不含 `assert_fact` 时，内核逐条拒收 `factsToAssert`，报告其余部分照收） | Task 输入、相关 Fact、装载的 Skill | 全量 JSONL + 结果契约 |
| `interactive` | 你本机的 pi | 同 `entry` 或按 Handle | 同 `entry`，但只读不消费（无 Turn，跨对话 peek） | 默认不回传 |
| `admin`（S11） | 平台管理员的管理员 Agent 自己的常驻容器，只在试验工作区；容器没有任何出网 | 以内核常量 `ADMIN_AGENT_CEILING_CAPABILITIES` 为上限：探索、起草、试验、提交管理员提案，加试验工作区里各门的 observe 类工具；没有 human 通道能力，没有平台范围的写能力 | 每轮开头一条「可以向哪些工作区提案」（只有 id）；不取入口的实时状态 | 不调 `report_turn`，Turn 的结果由 agent-host 报给内核 |

`entry` 一行写的是 S2 的工具集。S11 之后入口还有目标与定时任务的提议和读取：`propose_goal`、`get_goal`、`list_goals`、`get_goal_revision`、`list_goal_unresolved_actions`、`find_goal_precedents`、`propose_trigger` 等，以 `ontology/entry-agent.yaml` 的能力清单为准；让目标或定时任务生效的确认都不在其中。

**接口注入的机制**：扩展启动时向内核请求 Handle 内允许的 Operation 列表（含参数 schema 与说明），逐个注册为 pi 工具 `<gate>.<op>`；工具调用 → observe 类直接经内核转门；execute 类由 `tool_call` 拦截转 `request_action`。Worker 从头到尾只看到工具名与参数，看不到传输、地址、凭证。拦截是便利闸门，安全边界在 gateway。

**历史只往后加（遗留 1191）**：已经发给模型的内容不撤回、不挪动、不改写，每次请求逐字节重复上一次请求，只在末尾追加。前缀缓存靠它命中，有没有缓存断点的 provider 都一样；会核对历史的模型也靠它才继续回答。

- **`entry` 的实时状态是会话里的消息**（pi 的 `custom_message` 条目，`display: false`）。两个时机写入：一次运行开始时，写在用户这一轮输入之后；一批工具跑完、后面还有调用时，写在工具结果之后。两处各读一次内核（`get_entry_context`），没有变化就什么都不写。第一条是整份状态，以后每条只写变化：列表段只列新增或改变的条目和已不在的条目，图概览只列变了的计数。各条更新合起来比整份还长时改写一份整份，并写明取代前面所有的状态和更新，所以一段状态最多占两份整份，总量由压缩线封顶。
- **模型已经被告知的状态从会话本身算出来**（条目的 `details` 存各节内容，不发给模型），不靠进程内存：容器重建、切到别的对话再切回来都接得上。上一轮写进去的 Task 结果，下一轮仍看得见。读内核失败时写一条「可能已过期」，只写一次；读回来又没有变化时写一条「仍是当前状态」。被停止的运行不会把状态留给下一次运行。
- **状态消息不进压缩的输入。** 最后一份整份被压缩掉以后，在下一次调用前重写一份整份，写明它也取代摘要里的任何状态。
- **状态只对写它时的可见范围有效（遗留 1195）。** `get_entry_context` 带一个不透明的 `visibilityKey`，由图读取的读者（工作区、本人、能否看到所有 Operation 草稿）算出。内核上一次给的值和某条状态写入时的值不同，那条状态不再自动发给模型，之前的推理内容一起去掉（压缩的输入里也去掉），按现在的权限重写一份整份。进程还没读到过这个值之前，会话里已有的状态也不发，压缩的输入里不带推理内容。内核不给这个值时（内核比运行时镜像旧），扩展用进程自己的随机值顶上，每次换进程都当作变了：状态重写一份，前缀断一次。旧文字仍在会话文件里，智能体自己的 `read` / `bash` 读得到，与它调用工具得到的结果同一档（遗留 1075）。以后给 Source 加上可以改的可见范围时，这个值要跟着改，`visibility-key.guard.test.ts` 会红。
- **渲染时去掉** Fact 的观测簿记字段（`activityId`、`observationId`、`lastObservationId`、`lastObservedAt`）和空值，采集器重复观测同一 Fact 不算变化（这些字段 `explain` 仍可查）。
- **`worker`** 的 Task 上下文放在启动消息之前的固定位置，整个运行不变；预算提醒是会话里的一条消息，只说一次。

**例外，各断一次，之后接上**：工具清单变化（门接入或撤下，工具清单排在请求最前面）、系统提示变化（发版、Skill 变化）、换模型、压缩、图片超过预算（一次腾到五分之三，不是每来一张换一张）、可见范围变化后的重置。断开之前的推理内容，会核对历史的模型会用 400 拒绝；扩展认出这一种拒绝（错误文字里固定的那一句）后去掉之前的推理内容再问一次，会话里留一条 `nexttime-reasoning-cut` 标记，以后每次请求都按同一处去掉，所以前缀只变一次。以明文字段送回推理内容的接口（`openai-completions`）换成一句固定的占位，不删字段：有的供应商规定，带工具的请求里之前的回答缺了这个字段就回 400。同一处标记只重问一次，再失败按原样报错；两次调用都计入用量。不核对历史的模型不触发，请求不变。

**对话到多长压缩（遗留 1193）**：每个模型的上下文长度和单次最多输出，按「管理员填写、供应商返回、默认值（128,000 与 16,384）」的顺序取，两种来源分开存，读取永远不覆盖管理员填的。

- 压缩线默认 600,000 token，可以在供应商上改；实际生效的是它和「上下文长度减预留」里较小的一个，所以窗口小的模型在超出之前就压缩。预留是 16,384，窗口小于 65,536 时按四分之一。
- llm-proxy 算出来，写进 `models.json` 的 `contextWindow`、`maxTokens`、`compactAtTokens`；容器启动时换算成 pi 的按模型压缩设置（`compaction.modelOverrides`）。`models.json` 里没有压缩线的（旧版本写的）按 pi 的默认值。
- 供应商返回的单次输出最多用到 32,768，要更多由管理员填写：预算在调用之前检查，一次不封顶的回答就能超过一个 Task 的默认预算。Worker 用同一条压缩线，但默认预算（200,000）通常先到。
- 换供应商地址之后，对原地址读到的和填写的都作废，因为同一个模型名在别处是另一个模型。
- 放不下时先截短（遗留 1207）：压缩是把旧内容作为一次请求发给当前模型，这次请求也不能超过它的上下文。对话换到上下文短得多的模型，或者 `models.json` 里的长度比真实的大时会超过，pi 不管这件事，之后每一轮都答不出来。所以扩展在压缩前检查（`compaction-fit.ts`）：放得下的一字不改；放不下的先去掉长消息的中间，再略去最早的几条（第一条说明对话在谈什么，前面没有摘要时留着），并在内容里写明略去了多少。请求仍被模型以超长拒绝时，下一次按上一次的六成截。会话文件里的原文不动。
- 压缩后原样保留哪些也由扩展定（同一个文件的 `keepRecent`）。pi 按四个字符一个 token 数，中文实际是它的约四倍：要么留得太多、窗口放不下，要么认为没有旧内容可压缩，对话就停在超长上。所以镜像里的设置让 pi 只留最后一条（`keepRecentTokens: 1`），扩展再按供应商的实际计数往回加：模型还没回答的部分（本人的消息，或工具调用连同结果）只要窗口放得下就整段保留，因为摘要里只有它的一部分；更早的内容加上它，不超过压缩线的三分之一和整段对话的一半，按 pi 的数法也不超过 20,000 token，否则压完离线太近，很快又要压一次。挑选在 `session-context.ts` 去掉实时状态之前，截短在它之后，所以进摘要的内容都经过那一步。
- 工具结果进摘要时头尾都留（遗留 1213）：pi 只取每个结果的前 2,000 个字符，读日志时最新的几行却在末尾。扩展先把更长的结果截成头尾各一半，写明中间略去多少字符，总长不超过 pi 的上限。
- 对话里一轮最多自动压缩 20 次（遗留 1214）：模型反复去读摘要里没有的内容，每读一次又过线，就会一直压缩、一直付费，pi 不拦。到了上限，这一轮不再压缩：压缩线远低于模型的上下文时，模型看得到更多内容，循环可能就此结束；上面只剩一点余地时，这一轮很快因为太长而失败。下一轮重新计数。人主动要的压缩不计。Worker 没有这个上限：它的整个 Task 就是一轮，没有下一轮可以接着做，由 Task 的 token 预算管（I18），压缩也计入。

**`interactive` 同一套规则，换个地方存（遗留 1194）**：它的会话文件在本人的机器上，离开工作区以后平台够不着，所以状态不写进去，只存在 pi 进程的内存里：每一条记住自己跟在哪条消息后面，以后每次请求都放回原处，所以前缀同样只往后加。进程没了它们就没了：重启 pi 后接着原来的会话、或切到另一个会话时，状态重写一份整份，重启之前的推理内容去掉，前缀断一次。凭据被拒绝不算读不到：按可见范围变了处理，之前的状态和推理内容都不再发。用 `/tree` 离开一个分支并生成摘要时，摘要的输入不带推理内容。会话文件里只多一条 `nexttime-reasoning-cut` 标记，不含状态。

实现见 `packages/platform-extension/src/modes/session-context.ts` 与 `reasoning-cut.ts`（`interactive`：`live-context.ts`）。`append-only.sdk.test.ts` 用真实 pi 在 llm-proxy 支持的三种接口上逐处比对相邻两次请求，假上游会核对历史；pi 漂移检测也跑它。预发真实模型阶段的 `STEP real-usage-entry turn_call=first|later|unattributed` 按"每个 Turn 首次 / 后续调用"拆分入口用量（按调用时刻归属 Turn，未归属的单独计数），`STEP real-usage-entry-call` 逐次列出每次调用。

### 7.5 Gatekeeper：通用传输种类 + 接口清单

- **传输种类（S2 全部交付通用基类）**：`http`（REST / GraphQL，清单可从 OpenAPI 导入，GET 默认 observe、其余默认 execute 并按动词给默认影响半径）、`mcp`（代理外部 MCP server，`tools/list` 即清单，`readOnlyHint` 为 observe，其余 execute；自动批准需 `vetted`）、`cli`（门容器内的命令模板，如 `kubectl`、`gh`、厂商 CLI）、`ssh`（远程命令模板 + 命令策略表，兼容 RouterOS 这类只有 CLI 的设备）。后续：`db`（默认只读 SQL，写入以声明的存储过程为 Operation）、`browser`（无 API 系统的 RPA）。`docker` 是 `cli` 种类的一个预置清单。
- **协议**：`describe_operations`、`observe`、`simulate`、`apply`（以 `action_request_id` 幂等）、`apply_lookup`（只查这次 `apply` 的幂等记录、从不执行，遗留 287）、`revert`、`health`。
- **批准的定义即运行的定义（遗留 K）**：门按自己清单里的定义执行，内核批准的是工作区自己的 Operation 副本；两份可能不一致（门的清单在发布后变了，或自连门的清单与导入的 `manifestSource` 副本不同），批的是 X、跑的是 Y。所以 `observe` / `simulate` / `apply` / `revert` 每次都带内核批准的那份定义的摘要 `operationDigest`：`sha256:` + 规范 JSON，字段是门据以执行的 name、binding、params_schema、result_mapping、mode、reversibility（ssh 另含 blast_radius，命令策略在门上执行）；description、auto_approvable 这类只影响内核侧治理的字段不计入。门与自己运行的定义比对，不符或缺失即拒绝，409 `operation_definition_mismatch`，传输与凭据都不碰；`apply` 的幂等键已有结果时照旧返回那次结果（那次调用确实发生过）。execute 的摘要在建 ActionRequest 时与请求同一事务记下（`action_requests.operation_digest`），执行时发它，审批期间发布的新版本不是被批准的内容；reaper 不再重发 `apply`，而是调 `apply_lookup`（不带摘要，传输与凭据都不碰）：门在执行前先落盘记下键（D-11），键上有结果就取回；键上没有记录说明这次请求没有在门上执行过，门同时把键关闭（之后迟到的 `apply` 被拒、不会再跑），行记 `failed`（`apply_not_received`）（遗留 287）。用独立路由而不是给 `apply` 加标志，是因为 `apply` 的请求 schema 不拒绝未知字段，旧门会忽略标志照常执行；没有这条路由的旧门答 404，内核记 `failed: outcome_unknown` 交人核对，绝不改用 `apply` 去问；升级前留下的空值行按执行时已发布的版本，连已发布版本都没有就不调门、可读拒绝（`operation_definition_unavailable`）。存着的定义解析不了（没有摘要可带）时同样不调门：执行时记 `failed`，`observe_operation` 与 `request_action` 发起时答 409 `operation_definition_unavailable`（遗留 220，以前是 500）。同步路径：平台门的清单变更经 R-18 确认后，`refresh_operation_governance` 为定义变了的已发布 Operation 开一个 `import` 来源的修订草稿（version+1，审计 `operation.revision_drafted`），owner 发布后调用才恢复；门自己的待发布草稿按最新宣告重写，agent / 个人的提议不覆盖；`preview_gate_instance_enable` 的 `definitionDiffers` 标出哪些需要。摘要只有一份实现（`@nexttime/gatekeeper-base` 的 `operation-digest.ts`），内核与门共用。自连门暂无同步路径（遗留）。
- **命令策略表（`ssh` / `cli`）**：正则模式 → `mode / blast_radius / auto_approvable`；未命中默认 `require_approval`（I17）；整行和按命令分隔符切出的每一段都分类，取最严的（遗留 148：放行型规则只在每段都从段首命中时放行，`uptime` 的规则不再放行 `reboot; uptime`，也不再放行 `reboot #uptime`；拒绝型规则在段里任何位置命中都算）；审批卡片上的「总是允许」写入**该门**上这个动作种类的自动批准规则，对所有发起人生效（以 `(gatekeeper_id, action_kind)` 为键，复审 R-20 / 决定 D-15；同名动作在其他门上不受影响）。规则只允许勾选时那条请求所针对的定义（记下定义摘要与版本，遗留 218）：之后发布了定义不同的修订，或原地调高了影响，这个动作重新走审批，策略表里显示「已暂停」，直到有人对新版本重新确认。能勾的人与能批这条请求的人相同（I14，按目标门）。
- **结果映射**：Operation 可声明 JMESPath 映射把响应变成对象身份键与属性，门返回时内核写为 `observed` Fact；没有映射的结果只作为 Observation 挂在 Activity 上，仍可在对话里使用。
- **凭证**：基类内置共享（env）与 ConnectedAccount（门本地加密存储，按 `on_behalf_of`）；报销、审批这类必须以本人身份操作的系统用后者，库存、基础设施用前者。
- **连接流程**：`request_connection(kind, target)` 或「连接系统」页 → 卡片 → 人填地址与凭证（凭证直达门，不经内核持久化）→ 门实例注册 → 图里生成 `Gatekeeper` 与系统对象 → 若是 `http` / `mcp` 自动导入清单草稿 → owner 发布清单。
- 系统一侧的适配可以用任何语言；对平台一侧的协议不变。

### 7.6 Web（中台入口）

- React + Vite SPA，由 caddy 静态服务；一个 WebSocket；JSON-RPC 请求 / 响应 + 服务端推送（§9.4）。
- 页面：登录；对话（流式文本、工具调用行、Worker 拉起行、审批卡片：标题、Markdown 描述、模拟效果、动作种类、批准 / 拒绝 / 「总是批准此类」）；任务与 Worker 列表；连接系统（两件事：建立新门并填凭证；把已有的门授予某用户的入口 agent，cloudflare-os 的 capsule 语义）；审计与 explain 视图。
- **Explorer 挂载（S3）**：Semantica Explorer 静态构建挂在 `/explorer`，内核实现其 Graph / Decision / Lineage 契约（§9.5）；Ontology 与其他工作区隐藏，不承诺。Explorer 是 human 通道客户端：用调用者自己的 API key（`X-API-Key`）或控制台登录后内核签发的同源会话 cookie，不用 Handle；caddy 不持有任何 Explorer 凭证（W7）。

- **控制面（S3.11–S3.14，已实现）**：web 分「工作」（对话、任务、待我审批）与「治理」（成员与授权、系统接入、能力目录、模型与配额、审计）两区，治理区按 role 可见；每用户一份 **AgentProfile**（模型、启用的 Skill、可见的门、提示词附加）作为其 Grant 的**子集投影**，永不扩权；这一收窄（含工作区 AgentPolicy 的门上限）在执行时对运行中的 Worker 与 MCP Handle 同样生效：`request_action` 与 `list_allowed_operations` 按代表者**当前**的可执行门集合复查 Handle 里的门，`set_agent_policy` 改门上限时吊销所有入口会话，`issue_handle` 与入口 Handle 同样收窄（复审 R-37 / 决定 D-20）；第三方能力只有 Gatekeeper（含 `kind: mcp`）与 Skill 两种来源，不开放第三方 pi extension。详见 `docs/development-tasks.md` S3.11–S3.14。

### 7.7 模型策略

不绑定单一厂商。Worker 与入口 agent 侧复用 pi-ai 的 provider 实现；独立的 `llm-proxy` 服务做按 provider 的透传代理：用内核公钥在本地验证 Handle 签名（不逐请求回调内核；agent 容器的请求用绑定在其地址上的 Handle，I19）、注入真实 key、模型白名单（供应商的，再加 Handle 带的工作区允许模型 `mdl`：内核铸 Handle 时写入工作区当时的允许列表，列表外的模型 403 `model_not_allowed`，M1）、入站头白名单且默认剥离供应商侧工具（web 搜索 / 抓取、代码执行、MCP 连接器等由供应商出网的工具，R-30）、SSE 原样、用量与 80% 预算警告上报内核；内核进程不持有任何 provider key。内核自用调用（P3 起）用 OpenAI 兼容子集，同样经 `llm-proxy`。厂商与模型是配置 `${NEXTTIME_DATA}/config/llm-providers.yaml`，同一份配置生成内核路由表与 `models.json`。每个模型的上下文长度和单次最多输出从供应商的模型列表读取，读不到的由管理员填（遗留 1193，§7.4「对话到多长压缩」）。成本元数据复用 pi-ai 的 `ModelCost`。

### 7.8 采集器（TS）

`collectors/host-inventory`：dockerode + `systemctl` + `git remote` + 进程树；只采结构性事实；命令行在形成 Observation 前脱敏，`environ` 不读；service Principal，写 `observed` Fact；同源变化 supersede。

### 7.9 出网代理

下面是默认规则；整个断网的几种运行见 §5.4 I10 的「现状的例外」。

一个小的转发代理容器（几百行 Node，或 tinyproxy 加策略脚本），挂在 `control` 与 `workers` 两个网络上。规则：放行公网；拒绝 RFC1918、链路本地与平台内部服务名；按来源容器解析到 WorkerRun / 入口会话，套用其 WorkerDefinition 的允许 / 拒绝清单（`egressDeny` 目前只做拒绝清单；条目**只与请求的主机名比较**——精确匹配或 `.` 后缀匹配、不分大小写，如 `example.com` 同时挡 `a.example.com`；IP、CIDR、端口、路径、`host:port` 写进去永远不会命中，字面 IP 与内网段由代理内置的私网判定拒绝，不靠这张清单）；记录每个目标域名与字节数到该次 Activity 的 `metadata`。不解密 TLS。这是 I10 的实现，也是「agent 能抓公网、装包、clone 公开仓库」的前提。宿主网络若是 fake-IP 式透明代理（解析器把所有公网域名答成某个私有段，由本地代理映射回真实目标），用 `EGRESS_TRUSTED_RESOLVED_CIDRS` 声明该段：**域名**解析进该段视为公网，字面 IP 与平台子网仍拒绝；正常网络留空。这种解析器对内网主机名也答同一段，名字成了唯一信号，所以代理内置按名字拒绝的私网后缀（`localhost` / `local` / `lan` / `home.arpa` / `internal`），站点自己的内网域用 `EGRESS_DENY_HOST_SUFFIXES` 追加。

### 7.10 内核内部分层、模块契约、领域事件

**六层单向依赖**，用 dependency-cruiser 在 CI 强制（R1 / R3）：

| 层 | 内容 | 允许依赖 |
|----|------|---------|
| domain | `packages/shared`：枚举、转移表、capability 注册表、事件与 ActionDescription 的 Zod schema | 无 |
| substrate（图基底） | ontology、graph、epistemic、audit | domain |
| governance | capability、policy、approval、connections、llm-usage | domain、substrate |
| application | chat、task、host-bridge、worker（定义与 `find_*`）；S10 / S11 之后另有 goal、trigger、change-plan、admin-agent、packs、eval、attachment、linkage 等（§7.1） | domain、substrate、governance 的**服务接口与事件**，不读其表 |
| adapters | db、gatekeeper client、egress / llm-proxy 上报接收、supervisor client | 实现上层声明的 port |
| interfaces | http、ws、mcp、explorer-contract | application 与 governance 的服务接口 |

**模块契约**：每个模块拥有自己的表与迁移文件（`migrations/<module>/NNNN.sql`），只经 `index.ts` 暴露服务接口；不 import 其他模块的内部文件，不查询其他模块的表；跨模块联动经**领域事件**。

**领域事件与 outbox**：状态转移与业务写入在同一事务里写 `outbox` 表；一个派发器把事件投给进程内订阅者并标记已投递，重启后未投递的重放。事件词表在 domain 层（`packages/shared/src/events.ts` 的 `PLATFORM_EVENT_NAMES`，现状 18 个：`TurnStarted / TurnCompleted / TaskUpdated / WorkerRunUpdated / ActionRequestPending / ActionRequestUpdated / ConnectionRequested / ConnectionCreated / GatekeeperAddressChanged / FactAsserted / EgressObserved / BudgetWarning / GoalRunUpdated / StepRunUpdated / TriggerUpdated / TaskHandoffReported / TaskNotContinued / StepApprovalUpdated`）。规则：`chat` 与 `web` 只消费事件与只读视图，永不 import `approval` / `task`；审批路由是 `approval` 发事件、`chat` 订阅后写各持有者的系统消息。没有这条，outbox 只是更慢的函数调用。

**运行时适配层**：`host-bridge` 定义 `AgentRuntime` 接口：`start / prompt / stop` 与平台事件词表的事件流。pi 是**唯一计划的实现**，接口存在的目的是让 chat 与 web 永远看不到 pi 的事件名，而不是为了引入第二种运行时。

**机制与内容分离的物理形态**：内核是机制；内容以两种包交付，都是版本化 YAML 加文件，走 git 与 PR，经 human 通道发布进图：
- **领域包** `ontology/<domain>/`：`types.yaml`（ObjectType / LinkType / ActionType）、`skills/`、`procedures/`、`workers/`（WorkerDefinition）。`ops-assets` 是第一个，库存 / 报销 / 排班各一个。
- **接入包** `gatekeepers/<system>/`：`manifest.yaml`（Operation）、`policy.yaml`（命令策略表）、`mappings/`（结果映射）、`skills/`。`docker` 与 `ragflow` 是预置的两个。
- **CI 规则**：`packages/kernel/src` 下（测试 fixture 除外）不得出现任何具体系统名（`docker / ragflow / routeros / erp / oa` 等一张可维护的清单），命中即失败。内核里出现系统名，就是机制被内容污染的信号。

**规模门槛（review 时检查）**：单模块 ≤ 3000 行，单文件 ≤ 600 行，函数 ≤ 80 行；超过即拆，不等重构。这是 cloudflare-os 那个 11k 行 Overseer 的教训。

**测试分层**：domain 用纯单元测试（转移表穷举）；substrate 与 governance 用内核 + Postgres 集成测试；平台扩展与 gatekeeper 基类用契约测试（pi faux provider、fake 系统）；接口层用生成式一致性校验；端到端用 Playwright 与三个验收脚本。每层的失败都能定位到一层。

---

### 7.11 平台管理：使用面 / 管理面 / 维护面（总览与页面级设计见 `platform-admin-design.md`）

**问题（2026-09-11 复盘）**。到 v0.5.0 为止，一切身份都是工作区内的：一个"人"就是某个工作区里持
API key 的 Principal，没有平台级的用户，没有平台管理员；工作区与它的首位 owner 只能用内核容器里的
CLI 建（key 打印一次），LLM 供应商靠主机改 YAML 再重启 `llm-proxy`，门的注册也是 CLI。结果是一台
刚装好的主机上**没有任何能登录的账户**，登录之后也没有地方建工作区、加用户、配模型、看平台状态。
控制台只有"工作区内的治理面"（S3.11），没有"平台的管理面"。本节补上后者，且不动三条底线。
（本节 2026-09-11 当天修订过两次：第一稿把平台管理员放在一个"平台工作区"里，维护者随后要求
平台级的用户管理——能增改停用不同权限的用户、新用户能直接登录——于是身份上移一层，"平台工作区"
方案作废；第二稿的"一次性初始化令牌 + 初始化页"在 S4.1 落地后被维护者否决——装好的主机应当**有一个
能直接登录、直接管用户的管理员**，不该先读令牌、填一页表单、再等下一项任务才有管理页面——于是改为
预置 `admin`；第三次修订（同日）把整个平台按**三个面**重组——使用面（普通用户只用）、管理面（配置平台）、
维护面（维护平台），并把"管理面里的工作区管理"改为"个人区在共享图内、工作区配置归管理面"——这一版的
上位文档是 `platform-admin-design.md`，本节只保留身份模型、登录、审计、供应商与 I9、三条底线、迁移等
内核侧约束；两者冲突时以上位文档为准。）

**身份模型：用户在平台，成员资格在工作区**。

- `users`（平台级表，无 `workspace_id`、无 RLS，只有内核的身份模块读写）：`id`、`login`（唯一）、
  `display_name`、`password_hash`（`node:crypto` scrypt，不加依赖）、`platform_role`
  （`admin` | `user`）、`status`（`active` | `disabled`）、`must_change_password`、`created_at`。
- **成员资格 = 现有的 human Principal**：`principals.user_id`（human 必填、agent / service 为空）；
  `(workspace_id, user_id)` 唯一。一个用户在一个工作区里就是一个 Principal，工作区角色仍是那五个
  （`owner` / `builder` / `operator` / `member` / `auditor`，§5.1.1）——**平台级只加一个区分：
  `platform_role` 是不是 `admin`**，不另起一套权限矩阵。"不同权限的用户"由这两层组合表达：平台
  角色决定能不能管平台，工作区角色决定在某个工作区里能做什么。
- **平台管理员**就是 `platform_role = 'admin'` 的用户。能力注册表新增 `scope: 'platform'`，这类能力
  只对平台管理员放行、不需要工作区上下文；业务 Principal 调用得 403。反过来，**平台管理员在业务
  工作区没有任何数据权限**（看不到图、对话、审批），要在某个工作区里工作就得在那里有成员资格。
  管理权与数据权分开，是"隔离只增不减"在这里的落点。
- Handle 通道（agent / service）完全不变：Principal 与 Session 仍是工作区内的，`on_behalf_of`
  仍指向 Principal。

**登录：用户名 + 密码，会话 cookie；API key 留给自动化**。

- `POST /api/auth/login {login, password}` → 校验 → 内核签发**控制台会话** cookie
  `nexttime_console_session`（与 §7.6 Explorer 会话同一机制：EdDSA、Handle 密钥对签名、独立 `typ`、
  claims `{uid, sid, iat, exp}`；`Path=/`、`HttpOnly`、`Secure`、`SameSite=Strict`，8 小时），会话记
  在新的平台级表 `user_sessions`（`id`、`user_id`、`created_at`、`expires_at`、`revoked_at`、
  `user_agent`）。`sessions` 表（工作区内、FK 到 Principal、非空）不承载它——用户登录时还没有工作区。
  会话 8 小时到期后，cookie 被拒；用这个 cookie 认证的 `/ws` 连接也在同一刻关闭（`-32001` 后断开，与登出、撤销的踢出一样），不会等到下一次调用复查会话才发现，推送随之停止。到期时间在登录时定下，不顺延（遗留 677，`interfaces/ws/server.ts` `armSessionExpiry`）。
- **工作区上下文按请求给**：web 在每个能力调用上带 `X-Workspace-Id`，WS `authenticate` 带
  `workspaceId`；gateway 用 cookie 找到用户，再在该工作区找到这个用户的 Principal，之后与今天一样
  以该 Principal 执行。用户只属于一个工作区时前端自动选中；多个时侧栏有工作区切换器。否决：会话
  绑定单个工作区、切换即重签——切换器会变成登出再登录，且平台管理员的平台页面根本没有工作区。
- CSRF：`SameSite=Strict` 之外，状态变更路由要求自定义头 `X-Requested-With: nexttime`（浏览器跨站
  表单发不出自定义头）；WS 握手校验 `Origin`。Explorer 的 `nexttime_explorer_session` cookie 并入
  控制台会话（同一 cookie 即可访问 Explorer；`/api/explorer/session` 路由随之退役）。
- **API key 不消失**：human Principal 的 `api_key_hash`（Bearer / `X-API-Key` / WS `authenticate`
  `{apiKey}`）原样保留，三份验收脚本、e2e 工作流、`driver.mjs`、`bootstrap.js add-principal` 都
  走这条路，S4.1 不动它；把验收 harness 迁到 service Principal 是之后的任务。密码哈希是平台自己的
  身份存储，不是 I9 意义上的"外部凭证"——I9 说的是别的系统的凭证（provider key、门的凭证）。
- 密码由管理员设置时为**临时密码**（`must_change_password = true`，首次登录强制改）；否决"管理员
  直接设最终密码"。用户自己在"我的账户"改密码。OIDC 仍在 P5：届时 OIDC 主体映射到 `users` 行，
  本节的模型不需要改。

**三个面与工作区的定位**（细节 `platform-admin-design.md` §2、§4、§5）。

- **使用面**（普通用户）：登录直接落在对话页；侧栏只有对话、待我审批、我的任务、我的智能体、我的账户。
  用户在"我的智能体"里从管理员允许的模型中选自己的模型（S3.11 AgentProfile），自己的对话与上下文独立
  保存，发出的任务由后端 Worker 按共享图动态串起。**不配置任何东西**。
- **管理面**（管理员；可把某工作区委托给其 owner）：用户、工作区配置、模型与供应商、集成、模块、平台设置。
- **维护面**（管理员）：概览与首次运行清单、运行层、运行状态、平台审计、备份。
- **工作区 = 一个组织（或部门）的共享图**，RLS 数据边界与授权范围，一个部署通常一到几个。它不是个人的：
  Worker 要按全局图串任务，图必须共享。**个人区 = 用户在工作区里的私有部分**（自己的入口容器、Chat、
  AgentProfile、任务与审批——S1 / S3.11 已按用户隔离），建人时自动加入**默认工作区**（平台设置）为
  `member` 并生成 AgentProfile，登录即对话。否决"每用户一个 RLS 工作区"。
- 今天 owner 才能打开的工作区页（成员与授权、访问、系统接入、能力目录、模型与配额、审计）**原样搬进管理组
  的"工作区配置"**，普通 `member` 的侧栏里不再出现任何配置页；`owner` 角色保留为委托。
- **预置管理员**：kernel 启动时若没有活跃的平台管理员，创建 `admin`（`platform_role='admin'`），随机临时
  密码写 `${NEXTTIME_DATA}/secrets/setup/initial-admin-password`（0600；`host-env-init.sh` 建目录），首次登录
  强制改密，有管理员后文件删除、永不重生成；全新安装同时建默认工作区（`admin` 为 owner）。否决写死的默认
  口令；CLI `create-platform-admin` 只是文件丢了又不想重启时的兜底。env `NEXTTIME_PLATFORM_ADMINS`（可空）
  里的登录名始终是管理员、页面不可停用或降级（借 cloudflare-os `ADMINS`，防锁死）。
- **首次运行清单**（概览页，按真实状态打勾）：① 供应商与默认模型 → ② 默认工作区装了默认模块 → ③ 至少
  一个门实例健康并在工作区启用 → ④ 除我之外有用户 → ⑤ 运行层版本一致。
- **已有部署升级**：迁移 0019 回填的无密码用户在用户页显示"待激活"；管理员在概览页"绑定已有 API key"把
  那把 key 的成员资格归到 `admin`（`principals.user_id` 改指、空壳删除）；其他待激活用户由管理员重置临时
  密码或"合并到某用户"；成员也可 key 登录一次自设密码（`POST /api/auth/claim`）。三条路都只在目标用户
  还没有密码时允许。既有工作区即默认工作区。
- **人不用 API key 登录**：API key 是成员资格的自动化凭证；登录页的折叠项只为过渡期与验收脚本。
- **交付顺序**：P-A1 身份、用户与管理面骨架 → P-A2 使用面收口 → P-B 集成与模块 → P-C 运行层与运行状态 →
  P-D 模型与供应商（`platform-admin-design.md` §9；任务 `development-tasks.md` 同名小节）。

**`scope:'platform'`**。注册表新增该字段（缺省 `workspace`）；gateway 只对 cookie 会话且
`platform_role='admin'` 放行，不需要工作区上下文，业务 Principal / Handle 调用得 403；平台能力的事务显式
`set_config('app.platform','on',true)`，写目标工作区时再显式切到该工作区的 GUC。

**审计**。平台级操作（建用户、改角色、建工作区、配供应商、维护门目录）没有工作区。
`audit_records.workspace_id` 改为可空，RLS 策略加一条 `or (workspace_id is null and app_platform())`
（`app_platform()` 读 `current_setting('app.platform')`，只在平台能力的事务里置为 `on`）；行里
`metadata.target_workspace_id` / `target_user_id` 指向被操作对象。否决：单独的
`platform_audit_records` 表——审计要一条流，Explorer 与 `explain` 才不用查两处。跨工作区**读取**
（列工作区、成员数、`llm_usage` 汇总）同样只经 `app_platform()` 在少数几张表的策略上加读子句；写操作
每条都在事务里显式 `set_config` 到目标工作区执行，内核不获得任何通用的 RLS 绕过开关。
没有平台读子句的表（如 `objects`，只有工作区隔离策略，core 0045）不为平台加子句：平台能力要读时，
在同一事务里逐个工作区 `set_config` 进该工作区读、读完清回平台平面，与写同一个形状，只用于少数几处并且
各自写明哪些内容可以出工作区——控制塔的计数（`computeCrossWorkspaceOverview`）、草稿残留计数
（`platform_draft_residue`，只计数不列内容，I16），以及门实例的 `awaitingWorkspaces`（遗留 223，2026-11-20
维护者决定）：管理员采用门的新清单后，哪些启用它的工作区还有已发布的 Operation 要对齐并发布新修订才能恢复
调用。出工作区的只有工作区 id 与名字（`enablingWorkspaces` 已显示）和这些 Operation 的名字，按工作区名排序、
最多 20 个、另给总数；定义、草稿、摘要、谁发布的都不出工作区。只列工作区自己能结束的：被接入包的 Operation
开关禁用的不列，等平台采用的（`platform_adoption`，已在待确认清单的 `refusedOperations` 里）不列，门运行的
定义带只有门能设的参数、任何修订都发布不了的也不列（等门的维护者）。实现见
`packages/kernel/src/application/gates/awaiting-workspaces.ts`。

**供应商配置与 I9**。provider key 只在 `llm-proxy`（I9、决策 20），所以配置路径绕开内核：web →
caddy `/api/llm-admin/*` → `llm-proxy` 的管理端点。鉴权用内核签发的**平台管理员会话 JWT**（与控制台
会话同一签发机制，独立 `typ`，claim `platform: true`，5 分钟，由 `POST /api/platform/llm-session`
按需签发），`llm-proxy` 用它已有的 `handle.pub` 验签；内核从头到尾不经手 key。`llm-proxy` 自身：

- 配置从只读挂载改为它**自有的可写目录** `${NEXTTIME_DATA}/llm-proxy/`（`providers.yaml` +
  `keys.env`，0600，容器内唯一可写挂载；根文件系统仍只读，`cap_drop` 不变）；现有的
  `config/llm-providers.yaml` + `secrets/llm-proxy.env` 作为首次启动时的导入源，之后不再读。
- 热加载：管理端点写入后原子替换内存配置，不再要求重启；`make gen-models` 的逻辑搬进 `llm-proxy`，
  每次配置变更重写 `config/models.json`（**原地写入，不 rename**——它以文件 bind mount 进每个
  agent 容器，换 inode 会让运行中的容器永远看旧内容）。
- 管理端点：`GET /admin/providers`（key 掩码）、`PUT /admin/providers/<id>`（含 key）、
  `POST /admin/providers/<id>/test`（一次最小补全请求，只回成败与延迟）、`DELETE`。每次调用经现有的
  内部通道上报内核记审计 `provider.config_changed`。

内核侧 `list_models` 的目录改为按 `models.json` 的 mtime 重读（现为启动时读一次）。pi 只在容器启动时
读 `models.json`：**新模型列表对之后启动的容器生效**，已在跑的入口容器要等下一次重建。工作区的默认
入口模型从 `create-workspace --entry-model` 变为工作区设置（`workspaces.entry_model`），平台管理员
建工作区时选，owner 之后可在"模型与配额"页改（新能力 `set_entry_model`，minRole owner；作用于之后
新建的入口 WorkerDefinition 版本，现有已发布版本不动）。

**集成：接入包、门实例、连接**（`platform-admin-design.md` §6.3，取代此前的 `gate_catalog` 设计）。
`register-gatekeeper`（已于 P0b 移除）当初之所以是"不经过权限模型的 CLI"，是因为门的端点是 compose 内部主机名，绝不能由用户
输入。设计因此分三层：**接入包**（可部署的一种门：`gatekeepers/docker`、`gatekeepers/ragflow`，或通用种类
`http` / `mcp` / `cli` / `ssh`）由管理员定三态——禁用 / 可自连 / 平台预置——并可逐个禁用 Operation；
**门实例**由两条路产生：打包门启动时带稳定 `GATE_ID` 向内核 `POST /internal/gates/announce` 自注册（内部面
token），或管理员在集成页于**通用门宿主**（`gatekeeper-base` 多实例模式，承载 N 个 `http` / `mcp` 实例）里
创建，凭证由页面经 5 分钟平台 JWT 直达门宿主、不经内核；**连接**仍是 `request_connection` / ConnectedAccount。
工作区配置里的"系统接入"从目录**启用**门实例（`enable_gate_instance(gateId)`，端点来自实例而非参数）。
**一条落地路径（P0b）**：目录启用与工作区自接（`create_connection`）调同一个落地函数
（`application/gates/landing.ts`，静态守卫测试保证它是 Gatekeeper 与来源记录的唯一写入者），每个 Gatekeeper
恰有一个来源——目录实例（`workspace_gate_links`）或工作区自接（`workspace_self_connections`）。自接门不受接入包
三态与按 Operation 禁用约束，平台对它的切断是逐个暂停（`suspend_self_connection`，只有平台能改暂停状态，暂停后
每个 Operation 都被拒、观察也一样）；同一工作区同一地址只落一个 Gatekeeper（自接遇到已有的拒绝
`endpoint_already_connected`，目录启用遇到已有的自接门则认领它并转成目录来源）。MCP 分类与自动批准规则照 cloudflare-os `mcp-shared/src/tools.ts`：`readOnlyHint`
→ observe，否则 execute；自动批准只在 `vetted ∧ ¬destructiveHint ∧ idempotentHint`；`vetted` 只能由管理员
给平台预置实例打，随时可撤、立即生效。

**三条底线的对照**。① I9 不变：provider key 只进 `llm-proxy`，内核不经手；密码哈希是平台自己的身份
存储。② 审批：平台管理员在控制台做的是**人直接操作平台自身**（建用户、建工作区、配供应商、维护门
目录），不是 agent 经门去碰外部系统——**审计、不审批**，这是明确的设计决定而非疏漏；agent 触发的动作
仍全部走门与审批。③ 隔离只增：平台管理员没有业务数据权；RLS 只加子句不加绕过开关；`llm-proxy`
多了一个可写目录但根仍只读。

**迁移与兼容**。迁移为每个现有 human Principal 建一个 `users` 行（`login` 取显示名 slug 加短后缀、
无密码，用户页里显示为"待激活"），`principals.user_id` 回填；它们的 API key 原样可用。升级后的接管路径
见上文"已有部署升级"（管理员绑 key / 合并、成员自己设密码），不需要任何 SQL 或 CLI。验收工作区里的
测试 Principal 也会各得一个用户——它们在停用工作区后不可见即可。

**否决的方案：平台工作区**（本节第一稿）。把平台管理员做成一个特殊工作区里的 owner，复用 Principal
与 Session。它回答不了"平台级的用户是谁"：一个人在三个工作区就是三个互不相识的 Principal，管理员
无法列出"用户"、无法一次停用一个人，也没有地方放登录名与密码。上移一层之后这些都自然成立，
而平台工作区的所有用途（承载管理员、承载平台审计）都有了更直接的落点。

**什么仍需重启 / 何时生效**：完整生效表见 `platform-admin-design.md` §8。内核侧不变的两条：更换 Handle
密钥对仍需重启 kernel + llm-proxy；备份定时器是 E7，最后做。

## 8. 数据流

### 8.1 一轮对话

```mermaid
sequenceDiagram
  participant B as 浏览器
  participant K as kernel
  participant H as agent-host
  participant E as 用户的入口容器 pi
  participant S as supervisor
  participant W as Worker pi
  participant G as Gatekeeper
  B->>K: sendChatMessage(chatId, text)
  K->>K: Turn(Activity) 落库; ensure entry agent
  K->>H: prompt(userId, turnId, text)
  H->>E: RPC prompt
  E->>K: context 事件: 拉待审批 / 任务 / Fact
  E->>K: find_operations / find_workers(need) → traverse 元本体
  E->>K: invoke_worker(def@v, input, wait=true, timeout)
  K->>K: policy + 配额(I18) → Task(queued) → child Handle ⊂ entry Handle
  K->>S: spawn(agent image, mode=worker, env{HANDLE,TASK_ID})
  S->>W: run (runsc, 出网经代理)
  W->>K: observe / request_action(docker.container_restart)
  K->>G: simulate
  K-->>W: pending_approval + simulated
  K-->>B: 审批卡片 (WS push)
  B->>K: approveAction(id)   [human 通道, I14]
  K->>G: apply(action_request_id)
  K-->>W: executed (下一次 context 或阻塞返回)
  W->>K: Task completed(result)
  K-->>E: invoke_worker 返回 result
  E-->>H: message_update … agent_end
  H-->>K: 事件
  K-->>B: textDelta … turn end
  K->>K: Turn generated Decision / Task; 会话回流 Source
```

### 8.2 `invoke_worker` 的同步与异步

`wait=true` 只等到 `timeout`（默认 90 秒）；超时返回 `{task_id, status}`，入口 agent 结束本轮并告知用户「已交给 Worker，等待审批 / 执行」。Task 终态或审批状态变化时，chat 模块推送卡片；用户下一次发言时，`context` 事件把 Task 结果注入，入口 agent 续接。cloudflare-os 式的「turn 挂起直到审批」在 P5 评估。入口 WorkerDefinition 的 system prompt 必须教这套异步模型。

### 8.3 采集到可解释事实

同 v0.1 §8.1。

### 8.4 手段发现

`find_operations(need)` / `find_workers(need)` / `find_procedures(need)`：在平台元本体上 `traverse`，与用户的 Grant 取交集，返回可用的 Operation、`WorkerDefinition@version`、Procedure 及摘要；入口 agent 据此选 §8.5 的一种做法。`find_procedures` 的每条结果还说明这个 Procedure 能不能生成目标（`makesGoal`），并带上它的步骤和参数 schema；名称、描述、步骤和参数里的疑似凭据都遮成 `[redacted]`；一次回答里步骤和参数合计超过 16,000 个字符时，放不下的那条整条不给步骤，标 `stepsOmitted`，参数单独放得下就照给（提目标不需要看到步骤）（遗留 1175）。

### 8.5 编排模型：入口提议，人确认，平台推进，Worker 执行一步

四层的分工见 §1。入口 agent 每一轮按图上的状态选一种做法；后两种都是「目标」这一层，区别只在计划从哪来。

| 做法 | 何时 | 人确认什么 | 谁执行 | 例子 |
|------|------|-----------|--------|------|
| **直接观察** | 一次 observe 类 Operation 就能回答 | 不需要 | 入口 agent 自己调 `<gate>.<op>` | 「库存里 SKU X 还有多少」→ `inventory.stock.get` |
| **直接委派**（单步任务的捷径） | 一件事一个 Worker 做得完。可以含写入、跨几个门、跑得久，但没有「后一步要等前一步」 | 不确认计划；门上的写照走审批 | `invoke_worker(定义, 任务, gates=[…])` 建一个顶层 Task，Handle 衰减到所需的门 | 「查最大流量 IP 并找出进程」；「把这张发票提交报销」 |
| **目标** | 有几步，后一步要等前一步的结果或它等的审批；这几步由平台在对话之外接着推进。只有一步的事不是目标，哪怕它跑得久、要审批 | 请求人在控制台确认计划、验收检查、预算；之后的修订也由他决定 | 推进器按计划逐步建 Task，每步一个 Worker；平台执行验收 | 「把三台主机逐台升级，每台升完核对服务再做下一台」 |
| **按流程提目标** | 同一件多步的事反复出现，已经沉淀成 Procedure | 同上 | 已发布的 Procedure 版本作模板生成计划（`fromProcedure`），其余同目标 | 「每周一生成排班并通知」，配一个定时任务 |

**目标这一层做什么**：入口用 `propose_goal` 交出计划、验收检查和预算，到此为止，什么都还没跑。请求人确认后，内核里的推进器接手：按依赖开步骤，每步按请求人当时的授权铸 Handle、按 WorkerSpec 准入后起 Worker，失败按分类重试或暂停，超预算暂停，全部步骤完成后由平台执行验收。目标是否达成只看验收的依据（I-G5），不看 Worker 或入口怎么说。执行结果不对时修订计划（新的 PlanRevision），不靠对话记忆。概念、不变量与状态机见 §5.10。

**直接委派的适用边界**：

- 适用：一个 Worker 一次做得完的事。需要审批的写、跨几个门、耗时长，都不改变它是单步。
- 不适用：有依赖的多步。入口不应在几轮对话里用 `invoke_worker` 一环接一环地串，那样的推进依赖用户继续发消息，中途没有计划、没有预算、没有平台验收。
- 它没有的：人对计划的确认、平台执行的验收、步骤级的重试与修订。结果是否达成只有两种标注：请求人对这一轮的标注（`mark_turn_outcome`），或入口照 Procedure 的验证步标在 Task 上（`report_task_outcome`），都不是平台验收。
- 接续不算多步：一个 Task 接近 token 预算而交接里还有没做完的事，由平台换一个 Task 接着做，仍是同一件事（接续链）。没有进展，或没做完的清单和上一段一样，接续链就结束，不再续。
- **现状**：「多步必须走目标」是入口提示词里的规则（`ontology/entry-agent.yaml`），内核不拒绝连续的 `invoke_worker`。要不要升成系统约束，等直接委派占比的读数（路线图 §7 的 AN5）。

**沉淀成流程**：一件事第一次作为直接委派或目标跑通后，`propose_procedure` 提议，人发布。**现状的缺口**：只有全由 `worker` 步与 `verify` 步组成的 Procedure 能生成目标的计划；带 `operation` 步或 `approval` 步的生成不了，入口只能在对话里照着它一步步做（GO19，未实现）。代码里没有单独的 Workflow 引擎。

**定时**：定时任务到点按一个 Procedure 版本或一段话建目标，不经入口 agent，不起 Turn（§5.1.4、§5.10）。

入口 agent 的循环：理解需求 → 查图（Fact、先例、Procedure、可用手段）→ 单次观察够就直接答 → 单步的事选 Worker 定义（没有专用就用通用 `ops-runner`），衰减出只含所需门的 Handle，`invoke_worker` → 有依赖的多步先查同类目标的先例（`find_goal_precedents`），写计划与验收检查，`propose_goal`，告诉用户去控制台确认 → 缺手段就 `request_connection` 或问用户 → 收到结果后把持久知识写图、记 Decision，成功且新颖时提议 Skill / Procedure。没有预画的流程图：独立的子任务并行委派；有依赖的几步提成目标，不靠对话逐轮推进。

**写入业务系统的审批路由**：Worker 的 execute 类 ActionRequest 按 I14 路由给**持有该动作范围的人**，不一定是发起对话的用户。例如报销提交由申请人的入口 agent 发起，卡片出现在财务 operator 的队列与对话里；排班写回由 HR owner 批。请求者若同时持有范围且 `requester_can_approve` 允许，卡片出现在自己的对话里。**卡片出现的位置**：进入每个持有范围者自己的对话（作为系统消息）与审批队列；请求者的对话里只显示该动作的状态，没有批准按钮，除非请求者本人持有范围。Chat 仍然对其 owner 私有，跨用户传递的只是 ActionRequest，不是对话内容。

### 8.6 三个场景在全新平台上的走法

下面四段写于 2026-09，演示的是门、接口清单、审批路由与结果写回，用的是直接观察与直接委派。其中有依赖的多步，今天应提成目标（§8.5）。

**运维：RouterOS 找流量大户并定位进程。** 图里没有 RouterOS 门 → 入口 agent `request_connection(ssh, RouterOS)` → 你填地址与凭证 → 门与设备对象入图。`invoke_worker(ops-runner, "找出当前内网流量最大的 IP", gates=[routeros-1])` → Worker 经 `ssh` 门跑 RouterOS 命令，`print` 类自动放行，未知命令第一次要你批并可勾「总是允许」→ 得到 IP。IP 对应主机：查图；没有就再 `request_connection(ssh, 那台服务器)`。第二个 Worker 在主机上 `ss -tnp` 定位进程，装 `nethogs` 是中影响动作走审批。入口 agent 合成答案，`record_decision`。留下：两道永久的门、IP 与主机的 Fact、两次 Task 与会话、命令与审批记录、一条 Decision；Worker 提议的「RouterOS 找流量大户」Skill 你发布后成为下次的手段。

**库存：从 ERP 拉库存。** 「连接系统」页填 ERP 的 OpenAPI 地址与服务账号 → `http` 门自动导入清单草稿：`GET /stock` 为 observe，`POST /adjust` 为 execute 高影响 → owner 发布。此后「SKU X 还有多少」是直接观察，入口 agent 自己调 `erp.stock.get`，结果按映射写成 `Stock` 对象的 `observed` Fact；「把 X 的库存调成 100」是委派任务或直接一次 `request_action`，由持有 `erp.adjust` 范围的人批。

**报销：提交并推进一张报销单。** OA 系统用 `http` 或 `mcp` 门接入，凭证种类是 ConnectedAccount，每个用户绑定自己的 OA 账号，门按 `on_behalf_of` 取用，所以报销单以本人身份提交。申请人上传发票作为对话附件（artifact），入口 agent 委派 Worker 填单并 `request_action(oa.expense.submit)`；审批卡片按范围路由到财务 operator 的对话；执行后回写 `ExpenseClaim` 对象与状态 Fact。跑通两次后沉淀为 Procedure：校验发票 → 填单 → 提交 → 等财务批 → 回写通知。

**排班：每周生成排班表。** HR 系统（`http`）提供人员与可用时间，规则在知识库（`ragflow` 门），排班结果写回 HR 并经消息门通知。第一次是委派任务；成功后 `propose_procedure` 固化为五步（拉人员、拉规则、生成、写回需 HR owner 批、通知）；再配一个定时任务，每周一按这个 Procedure 的版本建一个目标，写回那一步的 ActionRequest 照样等 HR owner 批。**现状**：这要求五步都写成 `worker` 步或 `verify` 步；把「HR owner 批」写成单独的 `approval` 步的 Procedure 今天生成不了目标（GO19）。图里留下 `Staff / Shift / Rule` 对象与每周的 Decision，下次任何人问「为什么小王排了周三夜班」，`explain` 给出规则与证据。

三个场景用的是同一套机制：通用门 + 接口清单 + §8.5 的编排 + 按范围路由的审批 + 结果契约写回图。不同的只是本体模块（运维资产、库存、报销、排班各一份）与清单。

---

## 9. 数据 / API 设计

### 9.1 存储决策

同 v0.1：Postgres 17 + pgvector 唯一真源；`GraphStore` facade 先 SQL；Apache AGE 为第一升级路径（PG 版本兼容需核实）；独立图库只在需要在线图算法或深遍历时。

### 9.2 核心表（增量）

在 v0.1 的 `workspaces / principals / ontology_versions / objects / activities / links / conflicts / audit_records` 基础上增加或修改：

```sql
create table sessions (
  workspace_id uuid not null, id uuid not null,
  principal_id uuid not null,
  kind text not null check (kind in ('web','entry','worker_run','mcp_session','service')),
  on_behalf_of uuid not null,           -- I13：会话级，Handle 从此派生
  status text not null, created_at timestamptz not null default now(), expires_at timestamptz,
  primary key (workspace_id, id)
);

create table chats (
  workspace_id uuid not null, id uuid not null,
  owner_principal_id uuid not null, title text, visibility text not null default 'private',
  created_at timestamptz not null default now(), primary key (workspace_id, id)
);
-- Turn = activities(kind='agent_turn', chat_id, sequence, user_message, status in ('queued','running','completed','interrupted','failed'),
--   started_at：开始的时间，在等的和没等到的为 null)

create table capability_handles (
  workspace_id uuid not null, jti uuid not null,
  session_id uuid not null, on_behalf_of uuid not null,   -- 从 sessions 复制，不可改
  parent_jti uuid,                                         -- 衰减来源
  scope jsonb not null, expires_at timestamptz not null, revoked_at timestamptz,
  primary key (workspace_id, jti)
);

-- action_requests 增列
--   on_behalf_of uuid not null, await_decision boolean not null default false,
--   parent_worker_run_id uuid, actor_runtime text not null
-- outbox(workspace_id, id bigserial, event_type, payload jsonb, created_at, dispatched_at)   -- §7.10
-- quotas(workspace_id, key, value jsonb)                                                   -- I18，工作区策略数据
-- gatekeeper_instances / operations / skills / procedures 作为平台元本体存于 objects / links，状态与版本在 properties

create table worker_definitions (
  workspace_id uuid not null, id uuid not null, version int not null,
  kind text not null check (kind in ('entry','worker')),
  status text not null check (status in ('draft','published','deprecated')),
  definition jsonb not null,           -- 模型白名单、prompt、skills、扩展、所需 capability、能力上限
  proposed_by uuid not null, published_by uuid,
  primary key (workspace_id, id, version)
);
```

其余表同 v0.1（`sources` 增 `owner_principal_id`、`visibility`）。RLS 谓词扩展为：workspace 匹配，且（`visibility='workspace'` 或 `owner = current principal` 或存在 Share）。

### 9.3 Capability 契约（HTTP 与 MCP 两个投影）

| 组 | capability | 模式 | 备注 |
|----|-----------|------|------|
| chat | `list_chats` / `new_chat` / `send_chat_message` / `stop_agent` / `get_chat_history` / `subscribe_chat` | human | 只走 human 通道 |
| ontology | `publish_ontology_version` / `propose_ontology_change` / `get_type` / `list_types` / `validate` | execute（human）/ propose / observe | |
| graph | `get_object` / `traverse` / `search` / `list_facts` / `graph_overview` / `state_at` / `find_operations` / `find_workers` / `find_procedures` | observe | 结果带 `epistemic_status`；`find_*` 与调用者 Grant 取交集 |
| gate | `<gate>.<op>`（observe 类） | observe | 接口清单投影出的工具；入口与 Worker 均可 |
| | `<gate>.<op>`（execute 类）经 `request_action` | execute | 只有 Worker 的 Handle 可含 |
| connection | `request_connection` | propose（Handle 通道） | 产生连接请求卡片 |
| | `create_connection`（填凭证、注册门、导入清单草稿）/ `publish_manifest` / `connect_gatekeeper` | human（owner） | 凭证直达门；`connect_gatekeeper` = CapabilityGrant |
| meta | `propose_operation` / `propose_skill` / `propose_procedure` | propose | 私有草稿（I16）；Operation 草稿另对 owner、builder 可见（D-26：成员 Worker 的提案要由 owner 在能力目录审核发布） |
| | `publish_skill` / `publish_procedure` / `deprecate_*` | human | D-24：所有 `publish_*` / `deprecate_*` 为 `minRole: builder`，且只有该行的提案人或 owner 能发布 / 弃用；发布会替代（或弃用）别人提议的在用版本时，也要那位提案人或 owner（`publish_ontology_version` 仍只认提案人，`publish_manifest` 仍是 owner）。发布要带所审的 `version`：Skill / Procedure 发布的是该 id 下的最新版本，在查看之后有了更新的版本就以 409 `version_changed` 拒绝、不写入（遗留 300；版本行只改状态不改内容，所以版本即可绑定所审内容）；`install_module` / `upgrade_module` 同样带上所见的 `latestVersion` |
| | `discard_operation_draft` | human | 把一份不再发布的 Operation 草稿转成 `discarded`（`draft → discarded`，Operation 状态机多出的终态）：行、`exposes` Fact 和来源都保留，目录读取不再列出，版本号不复用（下次导入或提议在它之上开新版本）；同 D-24 规则，原因记在审计里（遗留 278）。草稿会在同一版本上原地修订，所以调用要带目录给出的 `draftDigest`：草稿在查看之后被改过，就以 409 `draft_changed` 拒绝、不写入；`publish_operation` 也必须带同一个参数（遗留 300） |
| | `update_operation_description` | human（write） | 原地改描述、不走草稿；描述会进每个 agent 的工具列表，所以同 D-24：`minRole: builder`，且只有该 Operation 的提案人或 owner 能改（门导入的 Operation 提案人是 owner）（遗留 123） |
| | `assert_fact` / `supersede_fact` / `invalidate_fact` | write | 直接写入图（不是 `propose` 草稿）；认知状态由调用方类型决定；Worker 运行写下的以它的 agent 主体断言（`inferred`），记在它自己的 Activity 上，不能指定 `activityId`；其他调用者指定的 `activityId` 必须是调用者自己启动的，且没有记录平台自己的来源（门、Worker 运行、附件等）；后两个能动哪些事实见 I5 |
| epistemic | `explain` / `record_decision` / `query_decisions` / `find_precedents` / `causal_chain` / `decision_impact` / `list_conflicts` / `resolve_conflict` / `verify_fact` | observe / write | Semantica 工具名与必填参数保持一致（`get_provenance`=`explain`，`get_causal_chain`=`causal_chain`，`analyze_decision_impact`=`decision_impact`）。`explain` / `causal_chain` 里一次 WorkerRun 自己的记录（它那条 `worker_run` Activity 的 `metadata`）按 `get_task` 的规则给，其余读者只得到 `taskId` 与 `workerRunId`（遗留 1171） |
| | `attest_fact` | human（write） | 人工确认证据（§5.6，遗留 89）；与 `verify_fact` 同一角色门 |
| governance | `request_action` | execute | Worker |
| | `approve` / `reject` / `list_pending` / `set_auto_approved_action_kind` | human | I14（`set_auto_approved_action_kind` 带上勾选所在的 `actionRequestId`，按目标门检查能否批准它；规则只允许那条请求所针对的定义，遗留 218） |
| | `get_action` / `list_action_requests` | human（observe） | 同一可见性谓词：owner 看全部；其他人只看匹配自己有效授权的（I14）或自己发起的；`get_action` 读不到的一律 404（R-42 / D-22） |
| | `list_my_action_requests` | human（observe，member） | C-017：只列代表调用者本人提出的请求（`on_behalf_of`），与角色和授权无关，owner 也只看到自己的；别人的 id 和不存在的 id 都是空列表。只用来跟进：带状态、等了多久、能批的人数（按角色，不给名字）、来源对话，不带参数和目标 |
| | `grant_capability` / `revoke_capability` / `set_policy` / `set_quota` / `issue_handle` | human（owner） | `set_policy` 的规则必须对应已发布的 Operation（按门：该门已发布，否则 404；全工作区：某个门已发布同名的，否则 400）；按门开自动批准要带 `operationVersion`，与现在发布的版本不符返回 409 `version_changed`（遗留 218） |
| | `list_handles` / `revoke_handle` | human（observe / write） | 遗留 168：`list_handles` 列出代表调用者的有效 Handle，各种会话都列：入口、Worker、管理员智能体的由平台在容器里持有，MCP 会话的由客户端持有。owner 另看到工作区 service Principal 的 Handle，但不列平台自己的内部服务主体（`__…__`，由平台持有和管理，`issue_service_handle` 也拒绝它们）的，别的成员的一律不列。每行写持有方式、签发和到期时间、能调用的能力、能否撤销，不出 token；按签发时间倒序分页。每行还带会话短编号 `sessionShortId`（会话 id 前 8 位十六进制，由 id 算出、不是 token 片段、不唯一，读者遇到相同的就多显示几位）和签发时写的备注 `sessionNote`：`issue_handle`、`issue_service_handle` 可选 `note`（去掉首尾空白，空白即无，至多 200 个字符，审计参数副本会删减的内容（`findSuspectedSecrets`：Handle、平台 API key、`password: …` 等）一律拒为 400，所以存下和列出的备注总与审计行一致，存在会话上，governance 0049），平台持有的会话没有备注；撤销的审计行也带 `sessionShortId`。`revoke_handle` 只撤销客户端持有的（bearer）Handle，做法和平台撤销外部运行时相同：把它的会话标为 `revoked`，governance 0042 的触发器撤销这个会话下的全部 Handle，结果和审计写撤销了几个。容器持有的 Handle 随对话或 Task 结束，返回 409 `handle_container_held`；看不到的（包括内部服务主体的）、已撤销或已过期的返回 404 `handle_not_found`，两次撤销同时到达时后到的一次也是 404，只记一条审计。auditor 能列不能撤销 |
| task | `invoke_worker` / `cancel_task` / `get_task` / `list_tasks` | write / observe | `invoke_worker` / `cancel_task` 为 `write`，不是 `propose`。`create_task`（只建不跑）于 W5 下架，见 `development-tasks.md` S2.7 实现说明。`get_task` 只对 owner、请求者（`on_behalf_of`）和该 Task 自己的 WorkerRun Handle 可见，其余一律 404（D-21，与 `cancel_task` 同一谓词）；owner 看全部 Task 只在人的通道（控制台），Handle 上读的是其 `obo` 本人的 Task，owner 的 Handle 也一样（遗留 417，与目标读取同一规则）；`list_tasks` 只列调用者自己的 |
| | `report_tool_calls` / `get_task_tool_calls` | write（handle）/ human（observe） | 遗留 155：Worker 运行中的工具调用记录。`report_tool_calls` 只认 Handle 自己会话（`claims.sid`）的 WorkerRun，不收运行 id，运行已结束返回 403；内核按对话工具调用记录的同一规则脱敏、截成预览，只增不改地存（task 0016 `worker_run_tool_calls`，每个运行至多 200 条）。`get_task_tool_calls` 的可见性同 `get_task`（D-21）：owner 读得到每个 Task 的记录，请求者读自己的，其余一律 404。**这是一类新的可见数据，和对话里的工具调用记录不同**：成员的 Worker 的中间输出（例如用成员自己的凭证读门得到的内容，已脱敏）owner 看得到；同样的内容出现在成员的私有对话里时，那条对话工具调用记录只有对话所有者看得到（可见性与所在 Chat 相同）。按 D-21「owner 看所有 Task」定（2026-11-20，协调决定，以后可改）。记录是 Worker 运行时自己的报告，门上做了什么以审计里的 `observe_operation` / `request_action` 行为准。 |
| worker | `propose_worker_definition` / `publish_worker_definition` / `deprecate_worker_definition` / `list_worker_definitions` | propose / human / observe | 发布 / 弃用同 meta 行（D-24） |
| ingest | `register_source` / `submit_observations` | propose | service |
| audit | `audit_query` / `reconstruct` / `export_prov` | observe（auditor） | `audit_query` 与 `platform_audit_query` 可按记录时间取一段（`createdFrom` 含、`createdBefore` 不含，C-021） |

MCP 工具 = Handle 通道可用行的投影。Semantica 的 17 个工具名与必填参数作为契约保留；其 skills 需按本平台 MCP 重写实现，只沿用子命令与输出格式。

### 9.4 聊天 WebSocket 协议

- 一个 WS 连接 `/ws`，human 通道认证后使用；JSON-RPC 2.0 请求 / 响应（带 `id`）+ 服务端推送通知（无 `id`）。
- 推送事件（借 cloudflare-os `AiChatSubscriber`）：`chat.message`（持久消息）、`chat.stream`（`textDelta` / `toolCallStarted` / `toolCallEnded` / `workerSpawned` / `taskUpdated`）、`chat.metadata`、`action.pending` / `action.updated`（审批卡片）、`task.updated`。
- **客户端规则：先 `subscribe_chat(chatId, startAfter)` 再 `get_chat_history` 翻页**，否则会丢事件。
- `chat.stream` 本身不持久化。每个工具调用结束时（Turn 结束时仍未结束的记为 `not_finished`），内核另存一条 `role='tool'`、`kind:'tool_call'` 的消息，内容为工具名、结果状态、参数与结果预览，`chat.message` 推送、`get_chat_history` 读取，可见性与所在 Chat 相同。形状见 `packages/shared/src/chat-message-content.ts` 的 `ToolCallMessageContent`。预览先脱敏后截断：参数 4000 字符，结果 16000 字符；载荷只读到预览长度再多 4096 字符，超出部分不读。工具调用记录是 agent 运行时自己的报告，可信度与 assistant 文本相同；能力调用以审计记录为准。实现见 `packages/kernel/src/application/chat/tool-call-record.ts` 与 `event-sink.ts`。
- **模型、工具与 Worker 输出的密钥脱敏**（`packages/kernel/src/governance/redaction/`；什么算形似密钥的值、怎么换掉，在 `packages/shared/src/redaction/`，内核外的包从 `@nexttime/shared/redaction` 用同一套规则）。入口容器里 pi 有 `bash`；v0.43.0 及以前 Handle 在其环境变量里，一次 `env`（含被提示注入诱导的）就能把 Handle 写进工具结果或回复。Handle 现已不进容器（来源绑定，I19），脱敏保留，对付的是其他会话里拿到的凭证与工具输出里的第三方密钥。内核在这些位置把形似密钥的值换成 `[redacted]`：实时 `chat.stream` 的文本（跨分段：末尾可能是密钥一部分的文本先扣住，最多 4096 字符，下一个非文本事件前放出；拼接后与整段脱敏逐字相同，单测在每个切点、每对切点上验证；一行里混用几层引号、一条规则遮住的值改变了后一条规则的读法时可能不同，见遗留 920 与 release.md §3.214、§3.217，落库的消息按整段脱敏）与工具参数和结果、工具调用记录、落库的回复（超过 256 Ki 字符截断）、能力调用写入审计的参数副本（所有通道，规则见本条末尾；处理器仍拿原参数）、Worker 结果的报告部分（summary、findings、Facts、evidence、artifacts；提议的 Operation 与 Skill 原样保留，因为批准的就是将要执行的）。识别的形态：JWT（含 Handle）、`Authorization`/`Cookie` 头、Bearer/Basic、PEM 私钥、常见厂商 key、平台 API key（遗留 906 起 `generateApiKey` 签发的是 `ntk_` 加 43 个 base64url 字符，凭前缀认，前面紧接字母或数字时不算，JSON 转义与 URL 编码之后除外（见下）；各处遮住，也进拒收凭据用的高置信规则和存量改写；升级清洗的比对同样认它）、`NAME=value` 与带引号的 env 行、YAML/ini/JSON 中以密钥命名的键、`--password` 类参数、查询串、URL 中的密码，以及能力声明的敏感参数。遗留 906 之前签发的旧格式平台 API key（单独出现的 43 个 base64url 字符，没有前缀可认）不再识别：它与 base64url 的 32 字节摘要、公钥同形，主机上的旧 key 轮换完后由遗留 906 第二步去掉，v0.70.0 读法的兜底（遗留 939）按名单跳过这一条；这种 key 也不再能认证（认证只认 `ntk_` 加 43 个字符的形状，`application/gateway/auth.ts` 的 `isPlatformApiKeyShape`，`release.md` §3.231），没轮换的贴出去也拿不来用；留下的只有只读的比对，升级清洗在改写之前读全库，按哈希与仍签发着的 key 比对（两种格式都认），只列出表、行的主键与 Principal 的 id，由人轮换（`release.md` §3.208），并按行列出存着这种形状的历史记录，只计数、不改写。平台 API key、JWT 与厂商 key 这几条从值的开头认的规则，把 JSON 转义（`\n`、`\uXXXX` 等）之后也当作开头，也认 URL 编码（`%XX`）之后：工具结果是 JSON 文本，单独占一行的值在里面跟在 `\n` 后面。按名字认的规则（env 行、`--password`、`password:` 等）不这样补：工具结果的 JSON 文本里含转义的字符串值（截断在中间的那个也算）解码后再跑一遍值规则和参数里遮住的值，改动的按 `JSON.stringify` 写回、没改动的逐字节不变，键名不扫；解码读过的字符串，按原文的那一遍不再读，带双引号的值（`\"…\"`）因此不会被拆坏（遗留 916）。纯文本里写成 `\"…\"` 的值（脚本、compose 文件、源码）当作一个带引号的值，到同一行的下一个 `\"` 为止整体遮住；以前开头的 `\` 被当成整个值，值本身留下。多转义一层的 `\\\"…\\\"`（日志里打印的 JSON 字符串）同样认，由同样长的一串反斜杠收尾（最多 7 个反斜杠，即三层：开头那串有上限，这条规则才是线性的）；JSON 文本又写进字符串里的 `\"键\": \"值\"` 按 JSON 键值认，值里内层的转义都是两个反斜杠，第一个不属于它们的 `\"` 收尾（遗留 919）。以反斜杠加引号开头、同一行没有收尾的值（工具输出被截断、字符串跨行）和 JSON 键值里没收尾的字符串，读到行尾或同一行第一个 `"` 为止，写成开头的引号加 `[redacted]`、不补收尾引号；纯引号没收尾的不算值，因为那个引号常常是提示语或标签的收尾引号（`input("Password:")`）。不带引号和没收尾的值都不把收尾 `\"` 的 `\` 算进去（遗留 921）。双引号里的值认 `\"` 转义，读到第一个没被转义、后面跟着空白、`,;)}]&.'|<>` 之一或文本结尾的 `"`，`{"password": "a \"b …"}` 整体遮住；没有这样的引号时照旧到第一个 `"`，前面紧挨着下一对的名字与分隔符、或后面隔着空白跟冒号的 `"` 也不收尾，以 `\` 结尾的值（`"C:\dir\"`）因此不会吞掉同一行下一对（#501 复看 #1577，#493、#501 复看 #1579）。带转义读的值（这种双引号值、`\"…\"`、没收尾的 `\"…`）都不读过同一行下一对会被遮住的名字与它值的开引号（开引号是 `'` 时，只在那个 `'…'` 里有 `"` 时才停），下一对由自己的规则遮住；写进字符串里的 JSON 键用 `=` 也认（`\"Password\" = \"…\"`；遗留 926，#501 复看 #1581）。名值对先判名字再取值，名字不是密钥名的一对不会把值里的密钥对吞掉（`note: password=…`）。名字、`--flag`、env 三条名值规则在原文上一起读：各自找，按位置从左到右取，落在已取一段里的不再算，交叉的两对都遮住、合成一处替换（实时流不从中间切开）；以前按先后在改写后的文本上读，前一条换掉的收尾引号会让后一条的值露出（遗留 928）。不带引号的值停在下一对前；没收尾的 `\"…` 开头是会遮值的键名、收尾引号和 `:` 或 `=` 时不当值读，那一对由名字规则读（遗留 929）。实时流读扣下的文本时，已放出的最后 8 个字符只作前文给规则往回看，规则不从里面起读。所有模式线性时间，按 200 KB 对抗输入测试。**这只是纵深防御**：编码过（base64、拆字符）的密钥照样能出去；对 Handle 的根治是来源绑定（I19，§11「agent 容器」）。审计参数副本（`application/gateway/dispatch.ts` 的 `auditParams`）在 Handle、人类、平台三个通道用与审批凭据核对（「二次确认」）同一规则：以密钥命名的字段下每个字符串与数字整体替换（`@nexttime/shared` 的 `namesASecretField`，即控制台遮蔽的规则），再加上述值模式；`redactedValues` 记替换个数。只是听起来像密钥的字段（`secretary`、`accessKeyId`）也被替换，这是接受的过度脱敏；例外是三个以密钥命名的治理设置：`credentialKind`、`credentialMode` 的值是两种凭据方式之一、`passwordMinLength` 的值是整数时照常显示（遗留 194，`isGovernanceSettingValue`），控制台遮蔽与审批计数同样放过，嵌在已遮蔽字段里的、取值不是这些的仍然替换。之后 `redactedParamKeys` 声明的字段整体换成占位。
- 一个 Chat 同时只允许一个没结束的 Turn（`running` 或 `queued`）；没结束时 `send_chat_message` 被拒，只能 `stop_agent`，在等的也能停。
- **同一个人别的 Chat 正在被答时不拒绝**（遗留 1180，§5.5）：`send_chat_message` 回 `turnStatus: 'queued'`，轮到时推一条 `chat.metadata`（`turnStatus: 'running'`）。`queued` 不是结束：等一轮答完的客户端只认 `completed`、`interrupted`、`failed`。页面只写在等另一个对话，不写是哪一个。
- **一条消息只发一次**（遗留 673）。客户端给每条消息配一个 `idempotencyKey`，范围是它所在的 Chat。发送超时后，那次请求可能还是到了内核；用同一个 key 重发，内核返回已经发出的那条消息和它的 Turn（`changed: false`，`turnStatus` 是那一轮现在的状态），不再开新的一轮，否则那一轮里的工具调用和审批会再执行一遍。同一个 key 配上别的文字，或者是另一个人发过的 key，会被拒绝，什么都不写（409 `idempotency_key_reused`）。数据库用唯一索引兜底：一个 Chat 里一个 key 只对应一条消息（`chat_messages.idempotency_key`）。不带 key 的发送照旧，每次都是新消息。实现见 `packages/kernel/src/application/chat/service.ts` 的 `sendChatMessage`。
- **心跳（遗留 672）**：静默断网时 socket 不报错也不关闭，推送只是停了，调用要等自己的 30 秒超时才失败。认证后的连接可以发 `ping`（参数 `{}`，结果 `{}`），控制台每 15 秒发一次，10 秒没有回答就放弃这个 socket 并立即重连。`ping` 只证明这个 socket 和内核还在应答：不读库、不进 dispatch、不记审计（每个标签页 15 秒一行会淹没审计）。会话被撤销不靠它发现：踢出总线当即关闭连接（R-05），每次调用也会复查会话。认证前发 `ping` 与其他非 `authenticate` 首帧一样被拒并关闭。
- **认证前的资源上限**（2026-10-02 复审 L1-16 / L5-12(b)）。威胁：`/ws` 不登录就能连上，ws 默认单帧 100 MiB、不认证也不超时，一个人开很多 socket、每个灌大帧或一直不认证，就能把 kernel 堆打满、OOM 重启，所有工作区的聊天、审批、Task、门执行一起停，重启后还能重来。现行上限：单帧 ≤ 1 MiB（与 `/api/cap` 请求体上限相同；超出由 ws 以 1009 关闭）；升级后 10 s 内没认证成功即以 1008 关闭；凭证解析期间同时只解析一个，期间到达的帧最多排 32 帧 / 1 MiB，超出以 1008 关闭。1008 关闭前不发 `-32001`，控制台把它当普通断线按退避重连，不会被登出。`/internal/agent-host` 与 `/ws` 共用同一个 `@fastify/websocket` 注册，但在自己的 socket 上把上限放回 100 MiB（门的原始输出还走这条链路，等 L5-12(a) 在 bridge 截断后再收紧）；它在升级前就经过内部平面守卫。实现见 `packages/kernel/src/interfaces/ws/payload-limits.ts` 与 `server.ts`。

**`action.pending` / `action.updated` / `task.updated`（S2.11）**：这三个不属于任何一个 Chat——一个 ActionRequest 的持有者可能横跨多个 Chat，Task 的所有者也可能当前没有打开任何 Chat——而是按**principal**推送：每个通过 `authenticate`（首帧或 Authorization 头）完成鉴权的连接，自动订阅该 principal 自己的这三类事件，不需要单独的 `subscribe_principal` 请求（复用 `authenticate` 已建立的会话）。字段形状（`packages/shared/src/events.ts`）：

| 事件 | 字段 | 说明 |
|------|------|------|
| `action.pending` | `actionRequestId, gatekeeperId, title, description, actionKind: {tag, label}, awaitDecision, simulated?` | 推给该 ActionRequest 的每个持有者（I14 范围内；持有者 = 能审批者：未停用、角色满足 `approve` 的 `minRole`、持有匹配范围，与 `approve` 前置检查同一谓词，R-38 / D-13）与发起者本人（§8.5：发起者只看状态，不看批准按钮——这条区分体现在**持久化的系统消息**里，WS 推送帧本身对持有者与发起者一致，是否显示批准按钮由 web 客户端按自己的 `list_pending`/授权范围决定）。`title`/`description` 由 `application/linkage` 从 `actionKind`/`gatekeeperId`/`resourceScope` 生成（`action_requests` 本身未存这两个字段——来自门的接口清单的更精确标题留给 S2.4/S2.13 落地后接入）。 |
| `action.updated` | `actionRequestId, status` | 推给同一组人（持有者 + 发起者），ActionRequest 每次进入 §5.5 状态图中一个"值得播报"的终态/中间态时（`auto_approved / approved / rejected / expired / denied / executed / failed / compensated`——`proposed`/`policy_evaluated`/`pending_approval`/`executing`/`verified` 不单独推送，前三个在 `request_action` 的实现里从不可单独观测到，后两个是内部过渡态）。 |
| `task.updated` | `taskId, status` | 推给该 Task 的 `on_behalf_of` 用户，Task 每次状态转移（含 `queued`/`running` 这类中间态）都推送——web 端按需过滤；对话里的**持久化**系统消息（`chat_messages`）只在 `waiting_approval / completed / failed / cancelled` 时才写。 |

推送与"下一轮 `context` 注入"（S2.11，见 §8.2）是同一份底层事件的两条独立投递路径：WS 推送是"当前在线才收到"的即时通知，`pending_context_items`（`application/linkage` 自己的表）是"离线也不丢"的补充路径——两者互不依赖，一个连接掉线不影响下一轮 `context` 补上同样的信息。条目归发起它的对话（调用 Worker 的那个 Turn 所在的对话），只在该对话的 Turn 里注入：同一 Turn 的每次模型调用都看得到同一批，该 Turn 的 `report_turn` 才确认；没有 Turn 的交互 / MCP 会话只读（peek），不消费（2026-10-02 复审 R-57，决定 D-23）。

#### 存下来的内容要不要改写（2026-12-22 定，遗留 157、191、192、193）

新增一个写入口时，先把要存的内容归到下面四类里的一类，按这一类处理，不再逐条登记「要不要改写」。按顺序问三个问题：

1. 存下来的这份以后会不会被执行，或原样交给另一个 agent 当输入？会，归 A。
2. 是人写的，还是 agent 或外部系统写的？人写的，归 B。
3. 是自由文本，还是填字段的结构化数据？自由文本归 C，填字段的归 D。

| 类 | 是什么 | 存 | 读出 |
|---|---|---|---|
| A 还会被执行，或喂给下游 | `tasks.input`、提议的 Operation 参数与 Skill 正文、连接地址 | **不改写**：改了就成了「批的是 X，跑的是 Y」。有疑似凭据时计数，批准或发布要带 `credentialsReviewed` | 给人看的每个出口遮：值规则加字段名规则（`shownFreeTextIn`，`secretFields`） |
| B 人自己写的话 | 对话消息与标题、批准或拒绝的理由、目标陈述、定时任务名 | **不改写**：记录是本人的陈述（I11） | 有作者以外的读者时，那条读路径必须过 `shownFreeText` |
| C agent 写给人看的自由文本 | 回复、`report_turn` 的摘要与决定、Worker 报告的文字 | **写入时改写**，值规则（`scrubAgentText`、`scrubReport`） | 同一套值规则再过一次，存量也遮 |
| D 填字段的结构化数据，进共享知识或审计 | Fact 与 Object 的属性、审计里的参数副本、门结果的 Observation | **写入时存遮过的副本**，字段名规则加值规则（`scrubGraphProperties`、`auditParams`、`keptGatePayload`） | 照存的读 |

Worker 报告里的 `output` 沾两类：写入时和报告的其余部分一起过值规则（C），但下一步要读它，所以不按字段名改写（A）；字段名规则只加在给人读的出口（遗留 192）。

### 9.5 Explorer 契约（S3，只做这些）

内核实现 Semantica Explorer 需要的：`GET /api/graph/nodes?limit&cursor`、`GET /api/graph/edges`、`POST /api/graph/search`、`GET /api/temporal/bounds`、`GET /api/temporal/snapshot?at=`、`GET /api/decisions`、`GET /api/decisions/{id}/chain`、`GET /api/provenance?node_id=`、`GET /api/provenance/report?node_id=&format=`，响应形状按其 `explorer/schemas.py`（`NodeResponse` / `EdgeResponse` / `DecisionResponse` / `ProvenanceNode` / `ProvenanceEdge`），含 `207` 部分成功约定；鉴权为 `X-API-Key` 或控制台会话 cookie `nexttime_console_session`（用户名 + 密码登录签发，§7.11；工作区由 `X-Workspace-Id` / 选择器 cookie `nexttime_workspace` / 唯一成员资格决定；W7 的 Explorer 专用 cookie 与 `/api/explorer/session` 已在 S4.1 退役）。Ontology、Vocabulary、Reasoning、Enrich、SPARQL、Manage 工作区隐藏。

---

## 10. 部署与运维

### 10.1 目录结构（pnpm workspaces，全 TS）

```
NextTime-AI/
├── docker-compose.yml  .env.example  Makefile  LICENSE  README.md
├── packages/
│   ├── kernel/               # Node + TS：Fastify + ws + pg；模块见 §7.1；migrations/*.sql
│   ├── agent-host/           # 入口容器的事件桥（AgentRuntime 适配，pi 唯一实现）
│   ├── worker-supervisor/    # docker socket；runsc；只允许 nexttime/worker-runtime
│   ├── platform-extension/   # 唯一的 pi 扩展，四种模式（entry / worker / interactive / admin）
│   ├── web/                  # React + Vite：聊天、审批、任务、连接系统、审计
│   ├── gatekeeper-base/      # 协议、四种传输种类、清单模型、凭证解析、幂等存储
│   ├── llm-proxy/            # 按 provider 透传；本地验 Handle 签名；持 provider key；用量上报
│   ├── egress-proxy/         # 公网放行、内网拒绝、域名记录
│   └── shared/               # domain 层：枚举、转移表、capability 注册表、事件与 Zod schema
├── gatekeepers/              # 接入包：<system>/{manifest.yaml, policy.yaml, mappings/, skills/}
│   ├── docker/  ragflow/     # 预置两个
├── worker-runtime/           # Dockerfile：pi（pi.version）+ platform-extension + 工具链（入口与 Worker 共用）
├── collectors/host-inventory # TS
├── explorer/                 # Semantica Explorer 静态构建的挂载说明与构建脚本（S3）
├── ontology/                 # platform-meta.yaml、entry-agent.yaml、ops-runner.yaml（S2.6，平面文件——
│                              # 不是本节原草图的 platform-meta/ 目录，见 development-tasks.md S2.6
│                              # 实现说明）；领域包 ops-assets/{types.yaml, skills/, procedures/, workers/}（S3）
├── deploy/caddy/Caddyfile  deploy/backup/
├── scripts/                  # accept_s1.sh accept_s2.sh accept_s3.sh check-capability-consistency.ts gen-models-json.ts check-kernel-purity.sh
├── .dependency-cruiser.cjs   # §7.10 的六层依赖规则
└── docs/  docs/runbooks/  (docs/private/ 不入库)
```

### 10.2 docker-compose 骨架

```yaml
services:
  postgres:
    image: pgvector/pgvector:pg17
    environment: { POSTGRES_DB: nexttime, POSTGRES_USER: nexttime, POSTGRES_PASSWORD_FILE: /run/secrets/pg_password }
    volumes: ["${NEXTTIME_DATA}/pgdata:/var/lib/postgresql/data"]
    secrets: [pg_password]
    healthcheck: { test: ["CMD-SHELL","pg_isready -U nexttime"], interval: 10s, retries: 5 }
    restart: unless-stopped
    networks: [control]

  kernel:
    build: { context: ., dockerfile: packages/kernel/Dockerfile }
    env_file: ${NEXTTIME_DATA}/secrets/kernel.env          # DB URL、Handle 密钥文件路径；无任何外部凭证（I9）
    secrets: [handle_key]                                   # Handle 签名私钥只进这一个容器：/run/secrets/handle_key
    # AGENT_RUNTIME=agent-host 是默认值（S1.5 后半：真正的 AgentHostRuntime 落地）；仍可用 .env
    # 里的 AGENT_RUNTIME=fake 切回 S1.4 的 FakeAgentRuntime。KERNEL_LLM_URL 是 AgentHostRuntime
    # 塞进每个 startTurn 命令里的 llmUrl（agent-host 再转给 worker-supervisor 的 /resident/spawn）。
    environment: { AGENT_RUNTIME: "${AGENT_RUNTIME:-agent-host}", KERNEL_LLM_URL: http://llm-proxy:8082 }
    # sessions/ 顶层挂载已移除（未使用——见 §10.1 目录结构与 S1.5a/S1.5b 实现说明）。
    volumes: ["${NEXTTIME_DATA}/config:/data/config:ro"]
    depends_on: { postgres: { condition: service_healthy } }
    networks: [control, workers]
    restart: unless-stopped

  agent-host:
    build: { context: ., dockerfile: packages/agent-host/Dockerfile }
    environment: { KERNEL_URL: http://kernel:8080, SUPERVISOR_URL: http://worker-supervisor:8081, KERNEL_LLM_URL: http://llm-proxy:8082 }
    # docker.sock 只读挂载：容器 stdio 附着（attach）放在 agent-host 自己，不扩到 worker-supervisor
    # 的 API（S1.5 后半的选择——见 packages/agent-host/src/container-io.ts 模块注释：保持已通过
    # S1.5a 主机验收的 worker-supervisor 完全不动）。group_add 理由同 worker-supervisor：非 root
    # （uid 10001）需要主机 docker 组 gid 才能连 socket，即使只读也一样。
    volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"]
    group_add: ["${DOCKER_GID:-999}"]
    networks: [control]                                      # 只到 kernel 与 supervisor；不挂载任何用户目录
    restart: unless-stopped

  worker-supervisor:                                         # resident mode: S1.5a; one-shot Task mode: S2.8
    build: { context: ., dockerfile: packages/worker-supervisor/Dockerfile }
    # config/ ro, except egress-sources.json re-mounted rw on top (no admin endpoint on
    # egress-proxy — the SOURCE_MAP_FILE is the documented registration contract, S1.5a).
    # group_add: non-root uid 10001 needs the host's `docker` group gid as a supplementary group
    # to reach /var/run/docker.sock (root:docker 660) — verified missing on the target host
    # (crash loop, EACCES) during S1.5a host verification; DOCKER_GID varies by host (`stat -c
    # '%g' /var/run/docker.sock`), 999 is only a common default.
    group_add: ["${DOCKER_GID:-999}"]
    volumes: ["/var/run/docker.sock:/var/run/docker.sock", "${NEXTTIME_DATA}/workspaces:/data/workspaces", "${NEXTTIME_DATA}/config:/data/config:ro", "${NEXTTIME_DATA}/config/egress-sources.json:/data/config/egress-sources.json"]
    # NEXTTIME_DATA: HOST path — bind-mount sources for spawned containers are resolved by the
    # daemon against the host fs, not this container's own /data/workspaces mount.
    environment: { WORKER_IMAGE: nexttime-ai-worker-runtime, WORKER_RUNTIME: "${WORKER_RUNTIME:-runc}", NEXTTIME_DATA: "${NEXTTIME_DATA}", KERNEL_URL: http://kernel:8080, KERNEL_LLM_URL: http://llm-proxy:8082, HTTP_PROXY_FOR_WORKERS: http://egress-proxy:3128 }
    networks: [control]
    restart: unless-stopped

  worker-runtime:                                            # build-only — produces the image worker-supervisor spawns by name (§7.3)
    build: { context: ., dockerfile: deploy/worker-runtime/Dockerfile }
    image: nexttime-ai-worker-runtime
    profiles: ["build-only"]

  gatekeeper-docker:
    build: { context: ., dockerfile: gatekeepers/docker/Dockerfile }
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
    networks: [control]
    restart: unless-stopped

  gatekeeper-ragflow:
    build: { context: ., dockerfile: gatekeepers/ragflow/Dockerfile }
    env_file: ${NEXTTIME_DATA}/secrets/gatekeeper-ragflow.env
    networks: [control]
    restart: unless-stopped

  caddy:
    build: { context: ., dockerfile: deploy/caddy/Dockerfile }  # caddy:2.10 + 内建 web 静态产物
    image: nexttime-ai-caddy
    ports: ["${KERNEL_BIND_ADDR}:8443:8443"]
    # 静态根随镜像走：Dockerfile 里构建 packages/web 并拷进 /srv/web（/srv/explorer 在 S3 前是占位目录，
    # 之后同样拷进镜像）；改 web 就重建镜像。Caddyfile 仍 bind mount，改路由不必重建。
    volumes: ["./deploy/caddy/Caddyfile:/etc/caddy/Caddyfile:ro", "${NEXTTIME_DATA}/caddy:/data"]
    depends_on: [kernel]
    networks: [control]
    restart: unless-stopped                                  # 以 root 运行（E8：官方镜像 /config 卷非
                                                                # root 场景需自定义 Dockerfile，超出范围）

  llm-proxy:
    build: { context: ., dockerfile: packages/llm-proxy/Dockerfile }
    env_file: ${NEXTTIME_DATA}/secrets/llm-proxy.env       # provider keys 只在这里
    volumes: ["${NEXTTIME_DATA}/config/llm-providers.yaml:/data/config/llm-providers.yaml:ro"]
    environment: { KERNEL_URL: http://kernel:8080, HANDLE_PUBLIC_KEY_FILE: /data/config/handle.pub }
    networks: [control, workers]
    restart: unless-stopped

  egress-proxy:
    build: { context: ., dockerfile: packages/egress-proxy/Dockerfile }
    environment: { KERNEL_URL: http://kernel:8080 }
    networks: [control, workers]
    restart: unless-stopped

  fake-llm:                                                  # S1.10 与主机验收专用：确定性 OpenAI
    build: { context: ., dockerfile: deploy/fake-llm/Dockerfile } # 兼容假上游，见 deploy/fake-llm/
    profiles: ["test"]                                       # 默认 up 不拉起；见 config/llm-providers.fake.example.yaml
    networks: [control]
    restart: unless-stopped

  backup:
    image: postgres:17-alpine                                # 与 postgres 同大版本
    entrypoint: ["/bin/sh", "/backup.sh"]                    # 每日 pg_dump + workspaces/config tar.gz，保留 N 份
    volumes: ["./deploy/backup/backup.sh:/backup.sh:ro", "${NEXTTIME_DATA}:/data"]
    secrets: [pg_password]
    networks: [control]
    restart: unless-stopped

networks:
  control: { ipam: { config: [{ subnet: "${NEXTTIME_SUBNET_CONTROL}" }] } }
  workers: { internal: true, ipam: { config: [{ subnet: "${NEXTTIME_SUBNET_WORKERS}" }] } }
secrets:
  pg_password: { file: "${NEXTTIME_DATA}/secrets/pg_password" }
  handle_key: { file: "${NEXTTIME_DATA}/secrets/handle.key" }   # 私钥在 secrets/，公钥 config/handle.pub
```

`${NEXTTIME_DATA}` 下：`pgdata/ sessions/ workspaces/ secrets/ config/ artifacts/ backups/ caddy/`。环境值在目标主机 `.env`，取值记录在 `docs/private/`。内核不对主机发布端口，只有 caddy 的 8443。

### 10.3 启动与验证

```bash
docker run --rm --runtime=runsc alpine:3.20 true && echo "runsc ok"
pnpm install && pnpm -r build && pnpm --filter kernel migrate
docker compose up -d
curl -sk "https://${KERNEL_BIND_ADDR}:8443/api/health"
nexttime workspace create demo && nexttime principal create --kind human --role owner alice
nexttime pack publish ./ontology/platform-meta --workspace demo      # 元本体 + 入口与 ops-runner 定义
nexttime pack publish ./gatekeepers/docker --workspace demo          # 接入包
# 浏览器登录 → 对话 → 看到 Turn 入图：
nexttime explain <turn_activity_id>
```

### 10.4 回滚

同 v0.1；增加：agent-host 重启不丢对话（真源在 Postgres + JSONL）；`worker_definitions` 发布不可变，问题版本 `deprecate`。

---

## 11. 权限与安全（刻意简化）

**三条底线，其余放开。**

1. **凭证不进任何 agent 进程，也不进内核进程**：系统凭证只在门，provider key 只在 `llm-proxy`；agent 容器 env 与文件系统里没有任何密钥（I9）。
2. **碰有凭证、在内网、有状态的系统才走门与审批**：公网上不需要认证就能做的事是观察，只记录不审批。一句话：凭证在哪，审批就在哪。
3. **用户隔离与审计不减**：两通道；Handle 带 `on_behalf_of`（I13）；审批者持有范围（I14）；每步入图。

在此之上的机制：

- **网络**：只有 caddy 有公网面；内核不发布端口；agent 容器经出网代理上公网、到不了内网（I10）；Gatekeeper 只被内核访问；Postgres 只对内核。
- **agent 容器**：入口与 Worker 同镜像，内置工具全开，runsc，只读根 + 可写工作目录，不继承 env，Handle 衰减，来源绑定（supervisor 注册容器 ip）。
- **来源绑定（I19）**：pi 与它的 `bash` 是同一 uid、同一进程树，容器里放什么模型都能读到，所以入口 agent 与 WorkerRun 的 Handle 不进容器。
  - **持有方（Holder）**：Handle 签发时按会话种类定，不由调用方选——`entry` / `worker_run` 会话的 Handle 是 `container`（claims 带 `hld: container`），`mcp_session` / `service` / `web` 的是 `bearer`。内核验证时再从签发会话的种类推一次，所以不带 `hld` 的旧 Handle 与回滚期间签的 Handle 也按种类判定。
  - **出示方式（Presentation）**：`container` Handle 只能以**来源**出示——worker-supervisor 起容器后把 `容器在 workers 网络的地址 → Handle` 写进绑定文件（tmpfs 命名卷 `handle-bindings`，0700 归 10001，supervisor 可写，内核与 `llm-proxy` 只读；Handle 不落盘），内核与 `llm-proxy` 对来自 `NEXTTIME_SUBNET_WORKERS` 的请求取对端地址（socket 本身的 `remoteAddress`，不看转发头）对应的 Handle；`bearer` Handle 只能放在请求头里出示，绑定来源出示它即拒。
  - **workers 平面**：来自 `workers` 网络的请求，内核只放行 `POST /api/cap/:name`、`GET /api/health` 与 `GET /api/source-binding`（返回绑在对端地址上的容器 id，不含 Handle），`llm-proxy` 只放行模型路由与 `/healthz`，其余（`/mcp`、`/ws`、`/api/auth/*`、Explorer、`/internal/*`、`/admin/*`）在看凭证之前 403；请求自带 `Authorization` 或 cookie（`llm-proxy` 上：provider 头里不是 `source-bound` 标记）即 401——容器里找到的别人的凭证在这里用不了。没有绑定的地址 401（先等最多 3 s，容器刚起、绑定可能还在路上）。这一种 401 带错误码 `unbound_source`，消息也以它开头（遗留 168）：它说明平台正在重新连接这个智能体，不涉及任何 Handle，网络上的对端被拒时本来就能知道这一点；其他 401 仍是通用的 `unauthorized`。工具调用被这样拒绝时，模型在工具错误里读到这个错误码。入口 Turn 的最后一次模型调用被这样拒绝时，agent-host 在 `turnEnded.modelRefusal` 上报告，内核把这个 Turn 结束为 `failed`，在对话里写一条 `system.agent_reconnecting`，控制台显示「智能体正在重新连接平台」，请人稍后再发一次。停止请求和预算拒绝优先（预算拒绝指这一轮入口会话的模型调用全被预算拒绝、模型一次也没回答，遗留 589；先回答过、后来预算才用完的一轮按下面的 `refused` 记）。最后一次调用以别的错误结束时（遗留 1066），`modelRefusal` 是封闭集合里的另外三个值之一：`refused`（4xx，限流以外）、`rate_limited`（429）、`upstream_error`（5xx、连不上或没有状态码）；Turn 同样结束为 `failed`，对话里写一条 `system.model_call_failed` 说是哪一种，控制台按种类说该做什么。这个值不带 pi 或供应商的原文。它是容器里 pi 对这次调用的记录、经 agent-host 从错误文字里读出来的，没有和 llm-proxy 自己的拒绝记录核对（遗留 901）：排错时把它当成智能体看到的情况，llm-proxy 的用量与拒绝记录才是它做了什么的依据；只有预算拒绝按 llm-proxy 的记录判定。
  - **生命周期**：绑定随容器——起容器后、spawn 返回前写入（写失败则 spawn 失败，新建的容器随即删除）；常驻容器每次复用重写；supervisor 主动停止或删除容器（停止、空闲回收、轮换、回收、Task 终止）时**先解绑再停**，容器还占着地址时绑定就已不在；崩溃、退出事件与 Task 回收时再删一次。解绑一律带容器 id，比较后再删：容器已退出后的那次解绑可能晚于 Docker 把地址分给下一个容器，下一个容器的绑定不动。supervisor 启动时（开始受理 spawn 之前）与 docker events 重连时按存活容器对账。绑定文件读失败、解析失败或不合 schema 时一律当作没有绑定（fail closed），同一版本最多每秒重读一次，瞬时的读错误（例如高负载下 `EMFILE`）能自愈。
  - **一地址一容器**：按地址认 Handle 的前提是每个运行中的容器在 `workers` 网络上地址唯一（Docker 网桥给每个容器自己的网络命名空间与地址；`runsc --network=host` 只把网络调用交给宿主内核，仍在该命名空间里，见 `runbooks/host-worker-runtime.md` §16）。系统强制而不是假设：supervisor 绑定时若该地址已绑给另一个**仍在该地址运行**的容器即拒绝（spawn 失败、新容器删除），死容器留下的绑定才覆盖；容器没有 `workers` 地址（例如 `docker run --network host`）时绑定失败；内核与 `llm-proxy` 只为 `NEXTTIME_SUBNET_WORKERS` 内的对端查绑定，回环或宿主地址上的绑定不生效——拓扑不对时容器不可用，不会放行。容器不能伪造源地址或 ARP：`CapDrop ALL`（无 `NET_RAW` / `NET_ADMIN`），runsc 的 `--net-raw` 默认关。
  - **地址复用的窗口**：容器自己退出（崩溃）时 Docker 先释放地址，supervisor 稍后才从事件得知；此时新容器可能分到这个地址，而旧绑定还在，直到 supervisor 在新容器启动后立刻绑定它。这段窗口里不运行模型可控的代码：镜像入口在启动 pi 之前反复问内核 `GET /api/source-binding`，绑定指向本容器（主机名是容器 id 的前缀）才继续，20 秒内等不到即退出（自检 `check=handle_binding`）。S1 `env-source-binding` 在部署运行时下逐容器核对地址互不相同、绑定与内核都指回该容器。
  - **泄露后的可用窗口**：容器 Handle 即使经旁路流出（日志、平台进程的内存转储），在平台外与其他容器地址上都被拒——可用面为零，窗口只剩它绑定的那个容器活着的时间；有效期仍是入口 24 h、WorkerRun 随 Task。`bearer` Handle 不变：`issue_handle` / MCP 会话最长 30 天、service 最长 365 天，由持有它的人或服务保管，泄露后到撤销或过期前可用，持有它的人在 `list_handles` 里看得到、用 `revoke_handle` 撤销（owner 也能撤销 service 的，遗留 168）；撤销即时生效（内核按 `capability_handles.revoked_at`，`llm-proxy` 按撤销同步，默认 15 s）。
- **审批默认值**：`blast_radius=low` 默认自动批准（双信号中的工作区规则默认开启 low），`medium` / `high` 要人批；未分类操作要人批（I17）；`requester_can_approve` 按影响半径；高影响的工作区规则不能关闭审批。开启自动批准的规则必须指定门（`gatekeeper_policies`，门规则优先于工作区级规则），工作区级（所有门）规则只能收紧（R-20 / D-15）。门规则没有表态的地方由工作区级规则补上（遗留 1251）：它的自动批准因定义变了而暂停期间，按工作区级规则审批，没有工作区级规则才用默认；它没写请求人能否自批时，工作区级的「不允许」照样有效（工作区级的「允许」不放宽门规则下的默认）。AgentPolicy 的 `allowMemberAutoApproveLow` 是强制收窄：关闭后所有发起人的 low 都要人批，个人 AgentProfile 只能再收窄；默认开启（R-21 / D-16）。
- **门**：自身信任域；`apply` 幂等；两种凭证；接口清单声明风险标注。
- **门上的观察（决定 D4 撤回，2026-09-27 维护者确认"只读调用不需要授权"；人类通道同日一并放开——"也放开吧"）**：observe 类 Operation 对本工作区内任何 Handle（入口 agent、Worker、外部 Claude Code / pi 的凭证）和任何成员本人（人类通道，控制台 / API key）都可调，条件是——门已在本工作区启用、Operation 已发布且不在平台连接器禁用清单上；Handle 通道另加：门没有被工作区 AgentPolicy 上限或调用成员自己的 AgentProfile 排除（这两项是成员**智能体**的配置，不限制成员本人的读取）。`auditor` 角色仍不碰门（§5.1.1）。门自己可以在这之上再收一层：docker 门读平台自己服务的日志，只给平台管理员在门实例上点了名的服务（遗留 1164，2027-01-01 维护者确认；规则在 `docs/docker-gate-proxy-design-2027-01-01.md` §7.4）。门 Grant 只管 execute 类：`request_action` 的执行类与未分类路径（含人类通道）照旧要 Grant + 审批，它读 observe 类 Operation 时与 `observe_operation` 同规则。每次观察照旧审计。实现上是一个谓词（`application/gates/observe-access.ts` 的 `observeRefusal`）：`observe_operation`（两个通道；人类通道以"无排除项"调用）/ `request_action` 的 observe 分支（两个通道）、`list_allowed_operations` 工具投射、可达性读模型、`find_procedures` 与「我的智能体」的可选系统清单都调它；Worker 的观察类工具走 `observe_operation`（Worker 基础能力，不随门范围衰减），执行类走 `request_action`；Handle 的 `resources.gatekeeper` 只表示执行授权（Grant 派生、按 Worker 衰减），不再决定能否观察（`productization-plan-v2-2026-09-26.md` §2 实现说明）。观察不经审批，所以参数在调用门之前先做凭据审查（遗留 175，`governance/redaction/credential-review.ts` 的 `reviewObserveParams`；两个入口都经 `runObserve`，两个通道都做）：只有几乎肯定就是凭据本身的值才拒绝（`secret-values.ts` 的 `HIGH_CONFIDENCE_SECRET_PATTERNS`，比上条值模式更严，命中的也都被上条遮蔽：PEM 私钥、JWT、厂商前缀 key、`Bearer` 后 20 位以上带数字的字面值、能解码成 `user:password` 的 `Basic` 值、`Authorization:` 头里 `token` scheme 后同样的字面值、URL 中不是 `$VAR` / `${VAR}` 的密码），400 `credentials_in_observe_params`，门不被调用，除一行被拒审计外不写任何记录（遗留 220：行里只有码、状态、Operation、被拒值的个数和它们在参数里的位置，参数副本只留 `gatekeeperId` 与 `operation`，不留任何参数值或其片段），错误提示调用方不要把凭据放进参数（门用它自己配置的凭据认证）。其余可疑值一律放行并记录：以密钥命名的字段下的值（`pageToken`、`nextPageToken`、`secretName`、`accessKeyId` 常是游标或资源 ID），以及只有文本模式命中的查询文本——observe 参数多是日志 / 指标 / 检索查询，`|= "Authorization: failed"`、logfmt 的 `token=expired`、`Authorization: Bearer $TOKEN`、`--password=$MYSQL_PWD` 是在搜索或占位，不是凭据（审查 #532 的误伤实测）。审计行记 `credentialReview: {suspectedSecretValues, suspectedSecretPaths}`，只记路径不记值，也没有 `confirmed`（观察不问人）；审计副本按上条规则遮蔽。取舍：文本模式里也可能是真凭据（`PGPASSWORD=<字面值>`、`--password <字面值>`、字符串里的 `"apiKey": "…"`），这些放行到门、只记录不拒绝——在 observe 调用里它们是发给门后端的文本，不改变门以谁的身份调用；审计副本也会把搜索词 `Authorization: failed` 存成 `Authorization: [redacted]`（接受的过度遮蔽，门收到的是原文）。会改变身份或目标的那几条路由门自己结构性地堵住，不靠模式：`http` 门把 OpenAPI 导入时标了 `x-in: header` 的参数作为真实请求头发出，所以调用方参数一律不得设置门拥有的东西——说明谁在调用、以哪个账号 / 租户、调用去哪里怎么走的请求头（`Authorization`、`Proxy-Authorization`、`Cookie`、门自己注入凭据用的头、`X-API-Key` / `Api-Key` / `X-Auth-*` / `*-Token` 等 key 头、代理断言身份的 `X-Forwarded-*` / `X-Remote-User` / `X-WEBAUTH-*`、`Impersonate-*`、`Sudo`、`X-Scope-OrgID` / `OpenAI-Organization` / `X-Tenant-Id` 这类账号选择头、`Host` / `Forwarded` / `X-Original-URL` / `X-HTTP-Method-Override`），同类 query 参数（`access_token`、`api_key`、`client_secret`、预签名 URL 的 `X-Amz-*` / `sig`、`sudo` 等；空 `params_schema` 的 GET 会把任何参数放进 query，同样检查），cookie 参数，以及会覆盖 binding 自带 query 的参数（不分大小写比较）；分页游标和重试键不受影响，按 `token` 前面那个词判断（`X-Page-Token`、`pageToken`、`NextToken`、`continuation-token`、`syncToken`、`$skipToken` / `$deltatoken`、`starting_token`、`resumeToken`、`after_token`、`Idempotency-Token`；`pageAccessToken` 的最后一词是凭据，照样拒绝），单独的 `key` 也不受影响。命中即在发请求前拒绝，不看值，403 `operation_refused`（`@nexttime/gatekeeper-base` 的 `GateOwnedParamRefusedError`，`kinds/http.ts` 的 `isGateOwnedHeader` / `isGateOwnedQueryParam`），observe、simulate 和 apply 都适用；`importOpenApi` 也不再把这些声明成参数（OpenAPI 3 本身规定 `Authorization` 头参数应被忽略），工具投射里看不到它们。发布时按同一条路由规则再查一遍（遗留 J，`gateOwnedParamsOf` 与调用共用 `kinds/http.ts` 的判定）：声明了这类参数的 `http` Operation 不发布，`publish_operation` 返回 400 `gate_owned_params` 并列出参数与位置；批量入口（`publish_manifest`、`enable_gate_instance`）跳过它、其余照常发布，并在结果的 `gateOwnedParamDrafts` 里报告；门修正清单后，`refresh_operation_governance` 按新宣告重写这份草稿。
- **TLS**：caddy。**身份**：S1 用 API key / 本地账号，P5 接自托管 OIDC；身份配置留在环境变量层。 **用户与平台管理员**：用户是平台级目录，`platform_role` 只分 admin / user；人用用户名 + 密码登录（本地账号即此），API key 留给自动化与 agent；平台管理员只有管理权没有业务数据权；初始化靠一次性令牌（§7.11）。

去掉的东西：入口 agent 的子进程模式、每用户 OS 账号、无出网网络、内置工具白名单。加上的东西：一个出网代理容器和一张默认策略表。

---

## 12. 可观测与审计

结构化日志固定字段 `workspace_id / principal_id / on_behalf_of / session_id / chat_id / turn_id / task_id / worker_run_id / action_request_id / gatekeeper / outcome / duration_ms`；不记凭证与 prompt 正文。OpenTelemetry：一个 Turn 一个 trace。指标：待审批数与等待时长、ActionRequest 终态计数、open Conflict、Fact 按状态分布、每 Task 与每 Turn 的 token 成本、入口 agent 重启次数、Worker 失败率。审计 append-only；`reconstruct`；`export_prov`；不变量 I1–I18 定时校验；出网域名与用量进入各 Activity 的 `metadata`。

---

## 13. 故障恢复

| 故障 | 恢复 |
|------|------|
| 用户的入口容器崩溃 | supervisor 以同一工作目录重拉，pi 从 JSONL 恢复；未完成 Turn 标 `interrupted`；下一轮注入「上轮中断」 |
| agent-host 重启 | 入口容器不受影响；事件桥重连并从最后确认的事件续读；对话在 Postgres 无损 |
| 内核或 agent-host 重启时有在等的 Turn（遗留 1180） | `queued` 的 Turn 留在库里不动，内核的启动扫描只把 `running` 的标 `interrupted`；agent-host 连上后由每 15 秒一次的巡查接着按序开始，没连上时一个也不开始。`TurnStarted` 投递到上限的 Turn 记 `failed`（`agent_start_failed`），结束没能落库、运行时也不再认的记 `interrupted`，免得一轮卡住这个人的全部对话 |
| Worker 崩溃 | Task 回 `queued`，attempt+1；已 executed 的 ActionRequest 不重复 |
| Gatekeeper apply 网络失败（遗留 287） | **内核到门**：连接没建立（拒绝连接、DNS、连接超时、证书校验与握手阶段的 TLS 错误）：请求没发出，`failed`（`gate_unreachable`），不当队头屏障；请求可能已发出后连接断开、超时、答复读不出或不是门的协议（`invalid_response`、未识别的门错误、门 500）：结果不明，行留 `executing` 并记审计 `action_request.outcome_in_doubt`，约 10 分钟后 reaper 调 `apply_lookup`——取回已存结果；门上没有执行记录则 `failed`（`apply_not_received`）；门答结果不明、门没有这条路由（旧门）或始终无答复到上限则 `failed: outcome_unknown` 交人核对；从不重新执行。结果不明期间这个门的队列停住（R-50，至少约 10 分钟），控制台在该行和排在后面的行上写明等待原因。**门到目标系统**：拿到目标答复前，只有证明没发出的错误是普通失败，其余（含未识别的错误）都记结果不明（409 `apply_outcome_unknown`）；拿到答复后，只有目标自己的非 2xx 状态或 JSON-RPC error 是普通失败，答复读不出、解压失败、不是约定格式都是结果不明；`ssh` / `cli` 只有 ssh 客户端自己的错误或命令起不来算没执行，被信号杀、输出超限、超时都是结果不明；`docker` 门记已成功的变更调用，之后的失败是结果不明。**取舍**：门和目标之间若有代理（如 docker-socket-proxy），代理自己的 502/504 与目标的答复分不开，按目标答复记普通失败；结构化的失败类别留给 GO1 |
| 审批超时 | `expired`；卡片更新；入口 agent 下一轮得知 |
| Worker 预算耗尽 / 派生链过深 / 并发超限 | I18：Task `failed: budget_exhausted` 或 `invoke_worker` 被拒，入口 agent 得到可转述的错误；owner 可调配额 |
| `llm-proxy` 或 `egress-proxy` 重启 | 无状态；进行中的流式请求失败一次，pi 自行重试；用量上报有 outbox 式重放 |
| outbox 派发器崩溃 | 事件已在事务内落库；重启后重放未投递事件；消费者幂等 |
| 内核重启 | 无内存态；扫描 `executing` 超时项与 `running` Turn |
| 库损坏 | `backup` 容器每日 `pg_dump` 与 `workspaces/`、`config/` 备份（S1.12），`scripts/restore.sh` 恢复并跑验收脚本 |

---

## 14. 验证

| 维度 | 检查 |
|------|------|
| 功能 | 一轮对话端到端；采集 → Fact → explain |
| 领域 | 抽取为 `extracted`，agent 断言为 `inferred`，采集为 `observed` |
| 状态 | ActionRequest / Task / Turn 非法转移被拒 |
| 关系 | 跨 Workspace Link 被拒；LinkType domain / range |
| 授权 | Handle 范围外被拒；Handle 通道 `approve` 被拒；I13 请求体 `on_behalf_of` 被拒；I14 范围外审批被拒；子 Handle 超父范围被拒 |
| 隔离 | 用户 B 看不到 A 的 Chat / 私有 Source；B 的 Worker 挂载不到 A 的入口目录（I15）；B 不能用 A 的 ConnectedAccount |
| 溯源 | 随机 Fact / Decision / Turn 的 `explain` 到 Source 与 Principal |
| 失效 | 杀入口容器后对话可续；杀 Worker 后 Task 回队且不重复执行；杀 outbox 派发器后事件重放不丢不重 |
| 审计 | `reconstruct(object, t)` 与快照一致 |
| Agent | 入口、Worker 与内核进程内无凭证；agent 容器直连内网失败、经代理公网通；派生链第四层被拒；预算耗尽 Task 失败可读 |
| 分层 | dependency-cruiser 零违规；内核纯度检查零命中 |
| 语义一致 | capability 注册表 = HTTP 路由 = MCP 工具 = WS 方法 = policy 可识别 action_kind（生成式校验） |

---

## 15. 路线图

| 切片 | 目标 | 内容 | 验收 |
|------|------|------|------|
| **S1 一个用户能聊，每轮入图** | 登录 → 对话 → 自己的入口容器回答 → Turn 成为 Activity | postgres；kernel 核心（workspace / principal / session / API key、graph 最小、activities、audit、chat WS）；agent 镜像 + supervisor + 出网代理 + `llm-proxy` + 备份容器；agent-host 事件桥；platform-extension `entry` 模式（图 observe 工具 + context）；web 聊天页；caddy TLS；outbox | 两个用户各自对话互不可见；杀掉入口容器后对话可续；入口 agent 能抓公网、跑脚本、写文件；从容器直连内网失败；`explain(turn)` 完整 |
| **S2 能经审批做事，动态拉起 Worker，接入任意系统** | 说需求 → `find_*` → `invoke_worker` → Worker 经门操作 → 审批按范围路由 → 执行 → 结果契约写回；「连接系统」把新系统接进来 | capability / Handle / policy / ActionRequest / approval（含范围路由）；平台元本体（WorkerDefinition / Gatekeeper / Operation / Skill / Procedure）；通用门基类 `http` / `mcp` / `cli` / `ssh` + 接口清单（OpenAPI / MCP 导入）+ 命令策略表；`request_connection` 流程；`docker` 预置清单；`ragflow` 作 `http` 门实例；结果契约；`propose_skill / operation / procedure`；审批卡片与连接卡片 UI；Task 视图 | 用户 A 接入一台 SSH 主机并请求重启测试容器：卡片出现、A 批准、门执行、`explain` 全链；A 用 OpenAPI 接入一个测试 API，入口 agent 直接观察其 GET；未分类命令第一次要批、勾选后第二次不批；用户 B 看不到也批不了 |
| **S3 图有内容、看得见、找得到** | 本体 v1 + 采集器让图有真实服务与依赖；Explorer 浏览；Claude Code 经 MCP 接入 | 领域包 `ontology/ops-assets/`（含 Process 与身份键）；采集器；冲突检测；`ragflow` 采集扩展与本体 v2；Explorer 契约与挂载；MCP gateway；`interactive` 模式；运行手册 | 入口 agent 能回答「哪个服务依赖哪个」并 explain；Explorer 展示图与决策链；Claude Code 经 MCP 观察同一图 |
| P3 | Semantica 抽取 Worker（Python） | `submit_observations`；语义级冲突 | 两个矛盾文档产生 Conflict |
| P4 | Code Graph 联邦与影响分析 | | |
| P5 | Procedure 的持久执行与定时触发：**已由 S11 的目标级执行与定时任务承担**（§5.10），没有做单独的 Workflow 引擎；事件触发仍未做。其余仍在这一行：`db` / `browser` 门；ConnectedAccount 的 OAuth 流程；turn 挂起式审批评估；OIDC；各业务领域本体模块（库存 / 报销 / 排班）按需 | | |
| P6 | 加固：备份恢复演练常态化、AGE 或图库投影、ReBAC 评估、性能基线、每门熔断器 | | |

S1 + S2 + S3 = 最小当前版本。这张表停在 2026-09；之后的阶段（S4–S11、收敛阶段）不在这里，排序见 `global-roadmap-2026-10-16.md`，进度见 `STATUS.md`。

---

## 16. 最小当前版本

包含：Postgres 17；kernel（全部 §7.1 模块，codegraph 除外）；agent 镜像（入口与 Worker）+ supervisor + 出网代理 + agent-host 事件桥；platform-extension 三模式；web；caddy；通用门基类 `http` / `mcp` / `cli` / `ssh` 与接口清单、命令策略表、连接流程；`docker` 预置清单与 `ragflow` 实例；结果契约与 `propose_*`；采集器；本体 v1 + 平台元本体 + 入口与 `ops-runner` 定义；Explorer 挂载（Graph / Decision / Lineage）；MCP gateway。

这是 2026-09 对「最小版本」的定义，不是今天的清单：目标级执行、定时任务、管理员 Agent、评测、能力包都是之后加的（§5.10）。

不包含：Semantica 抽取、Code Graph、目标级执行与定时任务（当时写作「Workflow 引擎与 Trigger」）、`db` / `browser` 门、ConnectedAccount 的 OAuth 流程（S2 只做静态个人凭证录入）、OIDC、图数据库扩展、turn 挂起式审批。

---

## 17. 未来增强

事件触发的 Trigger 与入站事件（到点触发已有，§5.10）；`db` / `browser` 门；ConnectedAccount 的 OAuth；OIDC；turn 挂起式审批；Worker 预热池；每门熔断器；`docs/adr/` 拆分与 capability 文档自动生成；把 MCP gateway 与 Explorer 契约拆成独立的接口进程；Semantica 推理引擎与 Explorer Ontology 工作区；ReBAC（OpenFGA）；Apache AGE；A2A；Hermes 记忆作为 Source。

---

## 18. 风险与反模式

| 风险 | 缓解 |
|------|------|
| 常驻入口容器被当成真源 | §7.2 连续性规则；S1 验收含杀容器续聊 |
| `invoke_worker` 阻塞工具调用等人审批 | §8.2 超时返回 `task_id`；prompt 教异步 |
| Worker 往入口 agent 目录塞扩展 | I15（容器边界 + 挂载规则） |
| 入口 agent 拿到门的 execute 能力 | 能力上限在 WorkerDefinition，gateway 强制 |
| 接口清单把写操作误分类为观察 | 导入时按动词给默认值，owner 发布前必须过目；未分类默认要批（I17）；`ssh` / `cli` 的策略表只放行明确只读模式 |
| agent 经公网把数据带出去 | 出网代理记录目标域名；WorkerDefinition 可加拒绝清单；敏感工作区可切到「仅允许清单」模式。这是有意接受的剩余风险，换取 agent 能干活 |
| 安全模型再次复杂化 | §11 只有三条底线；任何新增限制必须回答「不加它 agent 会拿到凭证吗、会越过用户边界吗」，否则不加 |
| Explorer 契约成本失控 | 只做 §9.5 的 9 个端点，其余工作区隐藏 |
| Semantica skills 误以为可直接复用 | 已纠正：只借 UX 规范 |
| 每用户一个 pi 进程的内存 | 空闲超时停进程，按需拉起 |
| pi 升级破坏扩展 ABI | 锁精确版本（当前 0.99.2）；契约测试 + `docs/runbooks/pi-upgrade.md` |
| 授权依赖 agent 可写数据 | 不用图边做授权；元本体只 human 通道写（I16） |
| 公开仓库泄露环境 | `docs/private/`；CI 扫描 |

不要做：不 fork cloudflare-os；不用 pi `packages/server`；不在宿主进程内用 SDK 托管多用户；不把业务逻辑放进 MCP；不用向量库承担身份与状态。

---

## 19. 决策记录

| # | 决定 | 落点 |
|---|------|------|
| 1 | **全 TypeScript**（取代 v0.1 的 Python 内核） | §3.3、§10 |
| 2 | MVP 入口 = Web + 每用户一个常驻 pi agent | §1、§7.2、§7.6 |
| 3 | 第一本体领域 = 目标主机服务与数据资产 | §15 S3 |
| 4 | 部署目标 = 目标主机；环境值在 `docs/private/` | §10 |
| 5 | 开源 MIT，暂不商用 | `LICENSE` |
| 6 | 不接入 Hermes 记忆、不绑定其目录 | §2.2 |
| 7 | LLM 外部、厂商中立、复用 pi-ai | §7.7 |
| 8 | 环境整改不做；E7 平台备份 P2 后重评 | 任务清单 |
| 9 | TLS 用 caddy | §10.2、§11 |
| 10 | 采集器纳入 agent 运行时自行拉起的子进程，脱敏在前 | §7.8 |
| 11 | 用户隔离模型：三层两横切，I13 / I14 / I15 / I16，五角色，两种凭证 | §5.8 |
| 12 | 入口 agent 每用户一个，能力上限固定 | §5.1.4 |
| 13 | `invoke_worker` 短超时异步；turn 挂起留 P5 | §8.2 |
| 14 | Explorer 复用限 Graph / Decision / Lineage；skills 不复用 | §3.2、§9.5 |
| 15 | 改动走分支 + PR | README |
| 16 | 安全模型简化为三条底线；agent 有真实工作环境（内置工具全开、经代理出网、装包）；入口 agent 改为每用户常驻容器 | §7.2、§7.3、§7.9、§11 |
| 17 | 接入任意系统靠通用门种类 `http` / `mcp` / `cli` / `ssh` + 接口清单 + 命令策略表 + 连接流程，全部进 S2 | §5.1.4、§7.5 |
| 18 | 编排三档：直接观察 / 委派任务 / 沉淀流程；审批按范围路由；Worker 结果契约；Skill 与 Procedure 入元本体。「三档」已被 #24 改写：多步的走目标，流程是计划的模板 | §8.5、§8.6 |
| 19 | 内核六层单向依赖 + 模块契约 + outbox 领域事件，CI 强制；chat 与 web 只消费事件 | §7.10 |
| 20 | `llm-proxy` 拆出内核，本地验 Handle 签名；内核进程零外部凭证（I9 改写） | §7.7、§10.2 |
| 21 | 机制与内容分离：领域包与接入包是版本化 YAML；内核代码不得出现具体系统名（CI） | §7.10、§10.1 |
| 22 | 失控防护配额（I18）；备份以 compose 内容器回到 S1（不改主机，回滚依赖它） | §5.4、§10.2、§13 |
| 23 | 平台管理：平台级用户目录（`users`）+ 工作区成员资格（human Principal 指向用户），平台角色只分 admin / user，工作区角色仍五个；人用用户名 + 密码登录、会话 cookie，API key 留给自动化；管理权与数据权分开；初始化用一次性令牌而非默认口令；provider 配置经 `llm-proxy` 自己的管理端点、内核不经手 key；门端点只来自平台维护的目录；平台管理员操作审计不审批。否决"平台工作区"方案 | §7.11、§11 |
| 24 | 平台持有目标与推进（2026-10-16 定，S11 实现）：入口提议、请求人确认、不调模型的推进器按计划版本推进、平台执行验收；直接委派保留为单步任务的捷径 | §1、§5.10、§8.5 |
| 25 | 平台管理员有自己的 Agent，只提议不授权；变更按授权分段，由各段的有权者干跑、审阅、应用、回滚；代码层未开 | §1、§5.10 |
| 26 | Trigger 只创建 GoalRun（2026-12-03 定）：不直接起 Turn、Task 或 Worker；第一版只有到点触发，含「一段话」这一种与入口提议、本人确认 | §5.1.4、§5.10 |
| 27 | 术语（2026-12-22）：代码里的 Goal 不改名为 Workflow，对外说「目标」与「流程」；不变量前缀在 §5.9 登记，规划器一组用 I-PL | §5.9 |

待决：无。

---

## 附录 A：方法论对照

Define what exists §5.1、§5.10.1；Vocabulary §5.9；Relationships §5.2–5.3、§5.10.2–5.10.3；Invariants §5.4、§5.10.4；State §5.5、§5.10.5；Current vs target §1、§5.10.6；Knowledge vs truth §5.6；World / Epistemic / Governance §4、§5.7；Capability / Policy §5.1.4、§9.3、§11；Schema §9.2；API §9.3–9.5；Runtime §6、§7、§10；Verification §14。
