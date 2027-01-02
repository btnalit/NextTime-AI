# docs 地图：先读什么、哪些是历史

> "现在到哪了"只看 [`STATUS.md`](STATUS.md)。本页只回答"这份文档是现行的还是历史的"，不复述内容。
> 与代码冲突时以代码为准。新增文档时在这里补一行。

## 1. 现行入口

| 文档 | 用途 |
|---|---|
| [`STATUS.md`](STATUS.md) | 唯一的进度入口：里程碑、时间线、当前波次、遗留清单 |
| [`global-roadmap-2026-10-16.md`](global-roadmap-2026-10-16.md) | 现行排号推进计划（S10 余项 + S11 主线：波次、任务号、依赖、验收） |
| [`plan-2026-12-23.md`](plan-2026-12-23.md) | 2026-12-23 重排：当天发现的问题、四层测试的缺口、三条车道的先后与版本；本阶段余下工作的先后以它为准 |
| [`development-tasks.md`](development-tasks.md) | 任务拆解与每个任务的"实现说明"（随合入追加） |
| [`runbooks/README.md`](runbooks/README.md) | 部署、验收、演练、发版、排障手册的入口；发版与主机跟随 tag 见 [`runbooks/release.md`](runbooks/release.md) §3 |
| [`status-history.md`](status-history.md) | 已完成阶段与波次的历史记录、STATUS 精简时移出的原文 |
| [`runbooks/dev-loop.md`](runbooks/dev-loop.md)、[`state/loop.json`](state/loop.json)、[`state/review-map.json`](state/review-map.json) | 开发闭环：角色、交接、遗留分档、记录与归档节奏、巡检；提醒线与体积上限、评审路由由脚本读这两个 JSON |
| [`briefs/`](briefs/) | 队列里一项的一页交接（`state/stage.json` 的 `brief`），交出的线程写，规则见 [`runbooks/dev-loop.md`](runbooks/dev-loop.md) §2.2 |
| [`host-upgrades/README.md`](host-upgrades/README.md) | 主机升级报告的约定与历次报告 |

## 2. 现行设计与规范

| 文档 | 用途 |
|---|---|
| [`graph-ai-middle-platform-design.md`](graph-ai-middle-platform-design.md) | 系统设计、领域模型、三条底线 |
| [`platform-admin-design.md`](platform-admin-design.md) | 使用面 / 管理面 / 维护面 |
| [`goal-orchestration-and-admin-agent-plan-2026-10-16.md`](goal-orchestration-and-admin-agent-plan-2026-10-16.md) | S11 方案：目标级执行（GoalRun / PlanRevision / StepRun）与平台管理员 Agent |
| [`goal-refutation-design-2026-12-23.md`](goal-refutation-design-2026-12-23.md) | RS3 事后反证最小版的方案（已实现）：请求人在目标结束后把它标为没达成，只增记录、不改原结论，先例与统计读的时候穿过它 |
| [`s10-evolution-plan-2026-10-04.md`](s10-evolution-plan-2026-10-04.md) | S10 方案与 11 项决定（可升级运行时、受治理的自进化、能力包 / Pack Contract v1）；剩余工作由全局推进计划排序 |
| [`admin-agent-packs-design-2026-11-06.md`](admin-agent-packs-design-2026-11-06.md) | S11 AA5g：管理员智能体看见并提议安装能力包 |
| [`pre-work-baseline-design-2026-12-23.md`](pre-work-baseline-design-2026-12-23.md) | RS2 开工前基线推广的方案（未实现）：验收检查分期望变化与要求保持，平台在第一步之前先看一次，不符就暂停；附一页「读数对照类检查」 |
| [`reading-compare-check-design-2026-12-31.md`](reading-compare-check-design-2026-12-31.md) | 读数对照检查的方案（未实现；协调线程 2026-12-31 定了排进车道 A 的 OC-0 到 OC-3，可撤回）：采集那一步报告的数量或名单，由平台自己经门看一次来对；只做步骤级，展开开工前基线方案的附录 A |
| [`goal-stats-read-models-design-2027-01-01.md`](goal-stats-read-models-design-2027-01-01.md) | RS4 与 AN5 三个读模型的口径（席位已定，第一片的内核部分已实现）：出口的三个数、检查统计、人工门、评测与生产对照、直接委派各怎么数、谁能看，分三片做 |
| [`agent-authored-programs-design-2026-12-31.md`](agent-authored-programs-design-2026-12-31.md) | agent 起草的工作区程序的方案（未实现；维护者 2026-12-31 认可设计，不进当前阶段，按触发条件挂）：agent 起草、平台在固件门上评测、人发布，在没有模型、网络、凭证的运行器里执行；I-N1 原文不动，取代的只有 S10 §5.7「明确不做」的一句 |
| [`wire-contract-conventions.md`](wire-contract-conventions.md)、[`contracts/`](contracts/) | 线上契约与语义约定，`pnpm contract:check` 校验快照 |
| [`kernel-transactions.md`](kernel-transactions.md) | 内核事务里等外部调用的规则（遗留 1074）：A、B 两档与改法、守卫怎么查、登记的调用点 |
| [`console-usability-dod.md`](console-usability-dod.md) | 控制台可用性完成标准（11 条） |
| [`testing.md`](testing.md) | 测试分层与命令 |
| [`test-coverage-gaps-2026-11-06.md`](test-coverage-gaps-2026-11-06.md) | 测试覆盖缺口清单与"功能—测试同步"机制（按批次实施，进度见 STATUS） |
| [`howto-connect-claude-code.md`](howto-connect-claude-code.md)、[`howto-connect-pi.md`](howto-connect-pi.md) | 接入 Claude Code / pi |
| [`console/README.md`](console/README.md)、[`console/inventory.md`](console/inventory.md)、[`console/handoff.md`](console/handoff.md)、[`console/backlog.md`](console/backlog.md)、[`console/refactor-plan-2026-11-28.md`](console/refactor-plan-2026-11-28.md) | 控制台前后端同步的基准：现状清单、前端交接约定、核心侧请求登记表、重构方案 |
| [`console-backend-followup-design-2026-12-03.md`](console-backend-followup-design-2026-12-03.md) | 控制台重构的后端跟进：需求差、对话附件（AT）、定时任务（TR）、其余契约项（CB）与协作规范；任务表在第 7 节（#1685） |
| [`attachment-parser-design-2026-12-11.md`](attachment-parser-design-2026-12-11.md) | 对话附件第二期（AT4）的默认方案：没有网络的解析服务（第 12 个镜像）、解析库的选择、文档、表格与 PDF 的定位与检查；第 14 节是 AT5、AT6 需要什么 |
| [`attachment-extraction-design-2026-12-17.md`](attachment-extraction-design-2026-12-17.md) | 对话附件第三期（AT6）的默认方案：抽取运行与抽取候选、平台核对原文位置、本人逐条接受后写成 `extracted` 的 Fact、可见性与冲突；第 19 节是五个分叉与协调线程的决定 |
| [`redaction-boundary-design-2026-11-27.md`](redaction-boundary-design-2026-11-27.md) | 脱敏换边界的设计决定（类遗留 962 及其队列） |
| [`redaction-write-entry-design-2027-01-01.md`](redaction-write-entry-design-2027-01-01.md) | 脱敏写入口的一页设计（未实现；凭据席位 2027-01-01 定了 D1–D7）：类遗留 1016 与遗留 1239 的共同边界，分三片做 |
| [`docker-gate-proxy-design-2027-01-01.md`](docker-gate-proxy-design-2027-01-01.md) | docker 门前面的代理只放行门用到的七种请求（遗留 1164），以及平台服务的日志要平台管理员点名才给读（维护者 2027-01-01 定）；另外三个 docker 代理照同一个做法收窄（遗留 1281）；都已实现 |
| [`tool-result-and-budget-design-2026-11-27.md`](tool-result-and-budget-design-2026-11-27.md) | 门工具结果与 Task 预算的设计（遗留 967） |

## 3. 已完成或被接替的阶段方案

这些文件页首有「历史文档」标注：排期、"目标""待做"是当时的计划，不代表现状。其中一些设计小节仍被代码、CI 或 `CLAUDE.md` 引用，标注里写明了是哪几节，这些小节仍是依据。

| 文档 | 阶段 | 接替者 |
|---|---|---|
| [`console-completion-plan.md`](console-completion-plan.md) | S6 控制台完善（2026-09-18） | 随 v0.14.0 发布；§2b、§5.4–§5.9 仍被代码与 CI 引用 |
| [`console-redesign-plan-2026-09-25.md`](console-redesign-plan-2026-09-25.md) | S8 控制台产品化重构 v1 | [`productization-plan-v2-2026-09-26.md`](productization-plan-v2-2026-09-26.md) |
| [`productization-plan-v2-2026-09-26.md`](productization-plan-v2-2026-09-26.md) | S8 产品化重构 v2 | S9 交付线、S10、S11（见 STATUS 时间线） |
| [`console-visual-p3-spec-2026-09-26.md`](console-visual-p3-spec-2026-09-26.md) | S8 P3 视觉重构规格 | 实施记录见 `status-history.md`（2026-09-26 起）；控制台现行标准见 `console-usability-dod.md` |
| [`convergence-plan-2026-09-25.md`](convergence-plan-2026-09-25.md) | S8 W3 起的收敛期方案 | S9 交付线、S10、S11；§6 W7 依赖升级决定仍有效 |

## 4. 时点快照（复审、回顾、审计）

按日期命名，记录的是当时的发现与判断，不随代码更新。STATUS 遗留表里的条目以 STATUS 为准。

| 类别 | 文档 |
|---|---|
| 代码复审 | [`code-review-2026-09-04.md`](code-review-2026-09-04.md)、[`code-review-2026-09-10.md`](code-review-2026-09-10.md)、[`code-review-2026-10-02.md`](code-review-2026-10-02.md) |
| 外部评审核对 | [`external-architecture-review-2026-12-05.md`](external-architecture-review-2026-12-05.md)、[`external-reports-digest-check-2026-12-10.md`](external-reports-digest-check-2026-12-10.md) |
| 设计复盘与调研 | [`design-review-2026-09-01.md`](design-review-2026-09-01.md)、[`reference-projects-and-oss-landscape.md`](reference-projects-and-oss-landscape.md) |
| 阶段回顾 | [`retrospective-2026-09-09.md`](retrospective-2026-09-09.md)、[`retrospective-2026-09-11.md`](retrospective-2026-09-11.md)、[`retrospective-2026-09-18.md`](retrospective-2026-09-18.md)、[`retrospective-2026-09-19.md`](retrospective-2026-09-19.md)、[`retrospective-s11-w3-admin-agent.md`](retrospective-s11-w3-admin-agent.md)、[`retrospective-2026-12-23-dev-loop.md`](retrospective-2026-12-23-dev-loop.md)（开发闭环为什么会漏项） |
| 演练 | [`rs1-rehearsal-2026-12-20/README.md`](rs1-rehearsal-2026-12-20/README.md)（RS1 沙箱彩排，v0.72.0，12 个目标与 7 条发现；不计入 RS1 样本） |
| 控制台审计与覆盖盘点 | [`ui-audit-2026-09-23.md`](ui-audit-2026-09-23.md)（主机 v0.16.2）、[`kernel-console-coverage-2026-09-26.md`](kernel-console-coverage-2026-09-26.md) |
