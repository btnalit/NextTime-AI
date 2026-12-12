# STATUS — 项目入口与进度（唯一真相）

> 这是"现在到哪了"的唯一入口。任何会话、任何阶段开始先读这里；波次合入、主机验收、发版
> 之后在同一 PR 或紧随的 docs PR 里更新这里。它只放三块内容：里程碑状态（含时间线与验收边界）、当前波次、遗留清单。
> 拆解与实现说明在 `development-tasks.md`，评估在 `retrospective-*.md` / `code-review-*.md`，
> 本文只链接不复制。与代码冲突时以代码为准，并修正本文。

最后更新：2026-12-12 第二批（成批记录 #1779：关 1096；巡检 12-12：development-tasks 的 S10 实现说明移到 archive、上限降到 440000，登记 1099（topic=doc-claim-inexact））。

## 1. 入口指引

| 想知道 | 去哪 |
|---|---|
| 系统是什么、领域模型、三条底线 | `graph-ai-middle-platform-design.md`、`design-review-2026-09-01.md` |
| 平台怎么配置、怎么用起来、怎么维护（使用面 / 管理面 / 维护面） | `platform-admin-design.md`（§7.11 的上位文档） |
| 任务拆解、依赖图、每个任务怎么实现的 | `development-tasks.md`（"实现说明"随合入追加） |
| 线上契约与语义约定 | `wire-contract-conventions.md`、`contracts/*.json`（`pnpm contract:check`） |
| 怎么部署、验收、演练、排障 | `runbooks/README.md` 起步；验收 `runbooks/accept-s1.md`、`runbooks/host-accept-s2.md`、`runbooks/host-accept-s3.md`、`runbooks/host-accept-s4.md`（每个已接入系统走一遍真实内核路径） |
| 已完成波次与阶段的历史记录 | `status-history.md`（含 2026-12-04 第二批及之前记过的时间线和已关闭遗留） |
| 已完成阶段（E、R、S1–S9）的任务拆解与实现说明，主机已走过的版本的主机步骤（release.md §3.1–§3.132、§3.133–§3.220） | `archive/e-r-s1-s9/development-tasks.md`、`archive/release-host-steps-3.1-3.132.md`、`archive/release-host-steps-3.133-3.220.md`、`archive/release-migration-reversibility-v0.10-v0.63.md`（release.md §6 迁移可逆性表 v0.63.0 及之前的行，#1697）、`archive/release-migration-reversibility-v0.64-v0.70.md`（v0.64.0 到 v0.70.1 的行，2026-12-05） |
| 测试分层与命令 | `testing.md` |
| 自动化与发布 | `runbooks/automation.md`、`runbooks/release.md`、`CHANGELOG.md` |
| 收敛期方案（S8 W3 起的波次、问题清单、已决遗留的落地设计） | `convergence-plan-2026-09-25.md` |
| 底座化路线与 S9 交付线 | `archive/e-r-s1-s9/development-tasks.md` §5f（讨论结论）/ §5g（S9） |
| 下一阶段 S10：pi 可升级运行时、受治理的自进化、能力包（含 OpenMetadata 定位与 8 个自进化项目调研） | `s10-evolution-plan-2026-10-04.md`（方案与决定）/ `development-tasks.md` §5h（任务拆分） |
| 新主线 S11：目标级执行（GoalRun / PlanRevision / StepRun）与平台管理员 Agent；全局排号推进计划 | `goal-orchestration-and-admin-agent-plan-2026-10-16.md`（方案与分叉）/ `global-roadmap-2026-10-16.md`（波次、任务号、依赖与验收，排序以它为准）/ `development-tasks.md` §5i（任务拆分） |
| 阶段评估与设计反思 | `ui-audit-2026-09-23.md`（控制台审计，S8 依据）、`retrospective-2026-09-09.md`、`retrospective-2026-09-18.md`、`retrospective-2026-09-19.md`（S6 无人值守实施）、`code-review-2026-09-04.md`、`code-review-2026-09-10.md`、`code-review-2026-10-02.md`（v0.35.1 全项目复审 + 遗留盘点；修复波次计划在其 §8，待决策在 §7）、`retrospective-s11-w3-admin-agent.md`（S11 W3 平台管理员智能体回顾与 D-W5 证据包，#986） |
| 遗留的专题设计（2026-11-27 起）：脱敏换边界（962 及其队列）、门工具结果与 Task 预算（967） | `redaction-boundary-design-2026-11-27.md`、`tool-result-and-budget-design-2026-11-27.md` |
| 控制台前后端同步（现状清单、重构方案、交接约定、核心侧请求） | `console/`：控制台前端自 2026-11-28 起由前端侧维护，核心侧不再直接改 `packages/web`（紧急修复除外）；`console/` 是两侧同步的基准（#1654） |
| 控制台重构的后端跟进：需求差、对话附件（AT）、定时任务（TR）、其余契约项（CB）与协作规范 | `console-backend-followup-design-2026-12-03.md`（#1685；任务表在其第 7 节，实现说明在 `development-tasks.md` §5i 末「控制台后端跟进」） |
| 文档地图（现行、已完成、时点快照各一组） | `README.md`（#1601、#1683） |
| AI 原生架构想法的核查与纳入计划（AN1–AN5、TR、AT、GO19，DG1–DG9 为对外交付前门槛） | `ai-native-architecture-review-2026-12-03.md`、`global-roadmap-2026-10-16.md` §7 |
| 对话附件第二期（AT4 解析服务：文档、表格与 PDF；任务 AT4a–AT4e 在第 12 节） | `attachment-parser-design-2026-12-11.md`（#1760） |
| 内核事务里等外部调用的规则（A 档禁止、B 档登记后允许，守卫与计数） | `kernel-transactions.md`（#1762，遗留 1074） |
| 外部评审的核对（逐条对 main 核实，登记了哪些遗留） | `external-architecture-review-2026-12-05.md`（#1727，1045–1052）、`external-reports-digest-check-2026-12-10.md`（#1740，1064–1074） |
| 接入 Claude Code / pi | `howto-connect-claude-code.md`、`howto-connect-pi.md` |

## 2. 里程碑状态

| 里程碑 | 目标 | 状态 | 证据 |
|---|---|---|---|
| E | 目标主机可跑全部服务 | 达成 | `runbooks/host-*.md` |
| R | monorepo lint / test / build / migrate | 达成 | CI `guards / quality / test` |
| S1 | 登录 → 对话 → 自己的 pi 回答 → Turn 入图 | 达成 | `accept_s1.sh` 22 PASS + 1 SKIP（2026-09-10，v0.4.2） |
| S2 | 说需求 → find_workers → invoke_worker → 门动作 → 审批 → 执行 → 写回 | 达成 | `accept_s2.sh` 66 PASS（2026-09-10，v0.4.2） |
| S3 | 本体 v1 + 采集器 + Explorer + MCP gateway | 达成 | `accept_s3.sh` 29 PASS（2026-09-11，新增 explorer-no-credentials 断言，PR #153，从分支在主机验证） |
| S3.11–S3.15 | 控制面、接入向导、AgentProfile、web 控制台、pi 漂移 | 达成 | `development-tasks.md` 各节实现说明 |
| 真实模型验证 | 真实模型跑 S2 / S3 场景，统计工具调用成功率 | 达成；S5.7 例行化 | W7（各 3 次）：docker_restart 2/3、api_observe 3/3、ssh_run_approve 3/3、ssh_run_auto 1/1、dependency_chat 2/3（`retrospective-2026-09-11.md` §2）。2026-09-18 v0.13.0（各 10 次）：docker_restart 0/10、api_observe 10/10、ssh_run_approve 3/10、ssh_run_auto 1/1、dependency_chat 10/10、make demo 0/1——两条新根因（遗留 30 第二根因 #208、遗留 44 / #210）；v0.13.1 复跑见 §2.2 |
| S5 | 基座打磨：I2 写入点强制、新鲜度与失效、数据与代码分离、prompt 契约守卫、加固批次、稳定性、真实模型回归、交付与演示闭环（S5.8，W11 最后） | **W9–W11 完成（2026-09-18，S5.1–S5.8）**；主机已应用到 v0.13.2（`drill-upgrade.sh` 演练 + 真实升级 + 三轮 `--real --runs 10`，数字见 §2.2）；`drill-install.sh` 无干净主机未实跑；S5.1 `warn → reject` 切换留给维护者在控制台点（I-S5-1 已为 0） | `development-tasks.md` §5b 各节实现说明；CI guards / quality / test（含 Postgres 集成套件）/ e2e 全绿 |
| S6 | 控制台完善：视觉体系（S6-A0）、遗留 41–44 与 B1、控制台闭环（S6-A：对话生命周期 / `approve.reason` / 审批与任务与审计上下文 / 能力目录编辑器 / 工作区与用户清除）、模型与供应商（S6-B）、接入启动器（S6-C）、原生图谱页（S6-D） | **已合入并发布 v0.14.0**（#217，2026-09-22；S6-B 密钥写入仍为 501 stub——维护者定为不过审批，S7-A 实现）；主机未应用 | `development-tasks.md` §5c；`retrospective-2026-09-19.md` §2（本机全包测试 + Playwright 36 / 36 + `accept_s1.sh --lite`）；CI 见 PR |
| S7 | 稳定与平台面收尾：供应商密钥写入、运行时稳健、P-B2b 模块、P-C 运行层与运行状态、演练脚本 | 达成（2026-09-23，随 v0.16.2 上主机；合入后复审无 P0，修复进 v0.16.1） | `status-history.md`「S7 稳定与平台面收尾」、`development-tasks.md` §5d |
| S8 | 产品化与修复：组件地基、六条用户旅程与旅程测试、截图回归与文案守卫、读模型 | 达成 | `status-history.md`「S8 产品化与修复」、`development-tasks.md` §5e、`ui-audit-2026-09-23.md` |
| S9 | 交付线：版本化镜像发布、发版应用脚本、升级可逆性 | 达成；D3 干净主机安装首跑推迟（维护者 2026-10-02：暂无干净虚拟机） | `status-history.md`「S9 交付线」、`development-tasks.md` §5g |
| S10 | 底座演进：可升级运行时、受治理的自进化、能力包 | W1 达成（随 v0.43.0–v0.46.0 上主机，S1–S4 通过）；W2 起 2026-10-16 并入 S11 | `s10-evolution-plan-2026-10-04.md`、`development-tasks.md` §5h、§3 |
| S11 | 目标级执行（GoalRun / PlanRevision / StepRun）与平台管理员 Agent | 进行中（2026-10-16 立项，#580）；关闭后开「收敛与真实信号」 | `goal-orchestration-and-admin-agent-plan-2026-10-16.md`、`global-roadmap-2026-10-16.md`、`development-tasks.md` §5i、§3 |
| 发布 | — | v0.70.1（2026-11-27：tag 108660c，含 v0.70.0 之后合入的脱敏修复 #1586、#1589、#1591、#1593、#1595、#1597：遗留 928–931、934、930、939、937，每段文本也照冻结的 v0.70.0 规则读一遍作下限；release run 45941239733：11 个镜像全部构建、签名并通过扫描，release channel 已发；没有迁移，compose、env、运行时契约（3）不变，回退代码即可；升级时存量改写在改写的三类里也遮住紧贴着收尾引号的旧尾巴；升级须知、已知问题、回滚写在 GitHub release 正文，对应 release.md §3.217–§3.220）。上一版 v0.70.0（2026-11-21，tag d45490c，§3.190–§3.216，11 个迁移） |
| 主机 | 按大版本攒着升（维护者 2026-11-06） | v0.70.1（2026-11-27 自 v0.63.0 升级，28 个迁移；apply `RESULT ok`，S1–S4、破坏性 S2 + S12 200/0、真实模型回归全过，没有回滚）。维护者在主机控制台上的待办：stability 的 `document.parse` 对齐到 medium；docker `container.restart` 的治理刷新（绑定补 `target`）；RS1 首个目标的端到端核对（检查点顺延到功能补齐的版本上主机之后，开始日与检查点日在那次主机窗口定，维护者 2026-12-03：入口容器按新镜像重建、规划器与评审员 selfcheck 行、旅程跑通）；自动续作（967 设计阶段 3）上主机之前，在控制台给主机上现有的工作区各定一个日成本上限，已有工作区不会被自动改，数值只记私有文档（`tool-result-and-budget-design-2026-11-27.md` §9） | `host-upgrades/2026-11-27-v0.63.0-to-v0.70.1.md`（#1603） |

> S1–S3 的「达成」以各自验收脚本为准。2026-09-10 复审曾发现 S3.2 的冲突检测在 Worker 断言主路径上不生效
> （`code-review-2026-09-10.md` §2.1），当时验收对 Conflict 的唯一断言是「采集器跑两遍后为零」，压制 Conflict 的缺陷
> 无论存在与否都表现为通过。该缺陷已按 §4 第 16 项修复（PR #137），`accept_s3.sh` 加了异源 Conflict 正向断言
> （PR #136）并于 2026-09-10 在主机通过。
>
> v0.5.0 已于 2026-09-11 在主机应用（无新迁移，全部镜像重建）：S1 22 PASS + 1 SKIP、S2 66 PASS、S3 29 PASS。

### 2.1 时间线（一个波次或一次发版一行，追加不覆盖；2026-12-05 及之前的行在 `status-history.md`）

| 日期 | 发生了什么 | 依据 |
|---|---|---|
| 2026-12-06 | **对话附件 AT3 内核三步，遗留 1012 关闭**（#1735 3d5a8d5、#1736 bf47ecb、#1737 281e8f3，内核、凭据、pi、主机/CI、UX 席位通过）：模型能标「能看图」；内核收图（图片开关、`model_no_vision`）；图随提示词交给模型。1060 同批登记并关闭；AT3 剩控制台（#1738） | #1735–#1737 |
| 2026-12-10 | **14 份外部审查报告核实**（#1740 56152bd，文档）：`external-reports-digest-check-2026-12-10.md`，R1–R11 登记为 1064–1074；协调线程定 1064、1065、1066、1068、1070 为 P2、下次发版前必须关，其余 P3；1046 归入类遗留 1074，123 的 `gate-host/` 未备份并入 1070 | #1740 |
| 2026-12-10 | **E4 入口记忆方案**（#1739 8cad570、#1741 0b7ac43、#1743 e9c3341，文档）：`e4-entry-memory-plan-2026-12-10.md`，维护者 12-10 定做，等上游 pi-memory-evolution 0.13.0 后开 E4-1；凭据、pi 席位的要求（P2 六条、P3 四条）写进方案，E4-1 前落实；登记 1075 | #1739、#1741、#1743 |
| 2026-12-10 | **新 P3 默认挂起延续**（协调线程，巡检 12-10）：本周新 P3 仍超上限，1040–1075 里除已排期的 1069、1074 外一律挂起；1048、1053 改挂起，1047、1049 作安全相关例外留在阶段内 | 巡检 |
| 2026-12-10 | **对话附件 AT3 控制台与验收场景**（#1738 17c08ab、#1744 cdc2ebf、#1745 8351d2d，内核、凭据、主机/CI、UX 席位通过）：平台设置图片开关、模型「能看图」、图片小图与宽×高；交给模型的图必须画得出；`accept_s2` 加 `image-*` 场景，`--real` 在模型能看图时跑 `image`。AT3 关闭待 main 上真实模型预演（默认并进阶段收尾那轮付费回归）。登记 1076、1077 | #1738、#1744、#1745 |
| 2026-12-10 | **崩溃重试不重复请求动作，Outbox 失败退避**（#1746 61d916d、#1747 209f494，内核、凭据、主机/CI 席位通过，core 0068，release.md §3.252）：关 1064、1068；1078 同批登记并关闭 | #1746、#1747 |
| 2026-12-11 | **入口 Turn 的模型报错记为失败并说明是哪一种**（#1748 448a0ed，内核、凭据、pi、主机/CI、UX 席位通过，release.md §3.253）：关 1066、900、901；登记 1079、1080 | #1748 |
| 2026-12-11 | **只等请求人确认的目标进「等你决定」，决定后通知自动已读**（#1749 cedb81f、#1752 1c75e67，内核、凭据、主机/CI、UX 席位通过，linkage 0006，release.md §3.254）：关 1065、1036；1081、1082 同批登记并关闭 | #1749、#1752 |
| 2026-12-11 | **备份带上门宿主数据、在线恢复先停运行时容器、容器日志有上限**（#1750 0c48050，凭据、主机/CI 席位通过，release.md §3.255，有升级演练步骤）：关 1070、1071，123 的 L9-3 一并关 | #1750 |
| 2026-12-11 | **内核连接池取连接与事务空闲有上限**（#1751 286da52，内核、主机/CI 席位通过，release.md §3.256）：关 1069，语句超时拆成 1083（挂起，等 RS1 慢查询样本）。下次发版前必须关的 P2 至此全部关闭 | #1751 |
| 2026-12-11 | **定时任务 TR4 完成，C-006 关闭**（#1754 cf1a3a5、#1755 a4687c5、#1756 6b1563e、#1759 88a7e83，内核、凭据、主机/CI、UX 席位通过）：定时任务跑出的 Task 与审批请求读带来源；步骤发出的审批请求写明来自哪个目标的哪一步、哪个定时任务；用量按定时任务拆。关 1052；登记 1084，1085、1086 登记即关闭。TR 线剩 TR5 与上主机实战 | #1754–#1756、#1759 |
| 2026-12-11 | **按天用量 CB8**（#1757 922c6c8、#1758 b6044cc，内核、凭据、主机/CI、UX 席位通过）：工作区所有者与平台管理员按 UTC 天看模型用量与费用，按人、模型或工作区拆；模型与配额页的用量趋势、平台概览的费用趋势、日成本行写今天已用。C-029、C-031、C-032 关闭 | #1757、#1758 |
| 2026-12-11 | **对话附件 AT4 默认方案与契约**（#1760 dc1aac5，文档；#1761 ceaaf01，内核、凭据、UX 席位通过）：`attachment-parser-design-2026-12-11.md`，任务 AT4a–AT4e；AT4a 定了解析协议、文档开关、失败原因与处理读数，无迁移 | #1760、#1761 |
| 2026-12-11 | **事务里等外部调用的守卫**（#1762 492e169，内核、凭据、主机/CI、文档席位通过）：`docs/kernel-transactions.md` 定规则，运行时守卫与计数（A 档 12、B 档 13，只降不升）；第 1 处随本 PR 改，关 1046。S11 阶段出口加「A 档登记数为 0」 | #1762 |
| 2026-12-11 | **事务里等外部调用的 A 档清零，遗留 1074 关闭**（#1764 3d12bb1、#1765 5471ffc、#1766 20afdf1、#1767 0c6f3c0、#1768 5cf78bc、#1769 0bd4a43，内核、凭据、主机/CI 席位通过，#1769 另有 UX）：问门、问 worker-supervisor、换入口容器、存成员凭据都挪到事务提交之后或事务之外，A 档 12 → 0，B 档 13 → 12。S11 阶段出口条件「1074 A 档登记数为 0」达成。入口容器滚动时投递改为先探锁（遗留 64 的守法），最坏约 1 分钟后开始 Turn | #1764–#1769 |
| 2026-12-11 | **撤回失败时控制台看得见凭据留在门上**（#1771 a0e2a75，内核、凭据、UX 席位通过）：`create_connection` 的拒绝在 `details.credentialLeftOnGate` 里说凭据留在了或可能留在了门上，接入表单提示去门上清理。关 1092（P2）、1093 | #1771 |
| 2026-12-12 | **对话附件第二期 AT4 完成**（#1772 496f038、#1773 01cd15b、#1774 0d2cc36、#1775 5f5a1d2、#1776 aad79a5、#1777 56549f3，内核、凭据、主机/CI、UX、文档席位通过）：解析服务（`packages/attachment-parser`，无网络、无凭据、只读，一文件一子进程）成第 12 个镜像；内核接上（core 0069，两条队列、单元、失败原因、按页按行读、可用性与健康探测）；控制台（文档开关、读数、选择器、预览、旅程 23）；运维手册 §17 与 `accept_s2` 文档场景，staging 从 v0.70.1 升级演练 S2 223/0。文档开关默认关。登记 1096–1098 | #1772–#1777 |

### 2.2 验收证明了什么，没证明什么

三份验收脚本证明的是**内核 / 门 / 扩展这一侧的链路成立**。两处已知盲区，排期时按此判断，不要把
「验收通过」读成「功能可用」：

- **真实模型的路径现在存在了**（`--real <provider/model> [--runs N]`，PR #156）。W7 主机上用
  真实模型各场景跑 3 次，证明了「模型自己选对工具」在 docker_restart 2/3、api_observe 3/3、
  ssh_run_approve 3/3、ssh_run_auto 1/1、dependency_chat 2/3 上成立，且失败都不是选错工具
  （`retrospective-2026-09-11.md` §2）。盲区：每场景只跑 3 次、只用了一个真实供应商和一个模型，
  样本量和覆盖面都远不足以下"稳定可用"的结论。**S5.7（#202）把它变成例行**：每次发版后
  `--runs 10`、`report-usage.sh` 汇总 token / 费用、`make demo` 作第六场景，任一场景 `<8/10` 记为该
  版本已知问题（`host-accept-real-model.md` §8 / §9）。首轮（2026-09-18，目标主机，各 10 次；
  供应商 / 模型与费用只在 `docs/private/real-model-2026-09-18.md`）：

  | 场景 | v0.13.0 | v0.13.1（#208 内核修复后复跑） | v0.13.2（#211 后复跑） | v0.34.0（2026-10-02，S9 D0；中间 21 个版本未跑） | v0.50.0（2026-10-30，主机，GO7b 最后一轮） | v0.63.0（2026-11-06，主机，S11 收尾一轮） |
  |---|---|---|---|---|---|---|
  | docker_restart | 0/10（动作已执行、Task `no_result`：S5.1 `reject` 拒绝 Worker 附带的 Fact 断言、整份结果契约被拒——遗留 30 第二根因） | 7/10（3 次失败全是入口 agent 没派工 `task=none`，模型行为；7 次派工的全部完成，修复确认） | 7/10（同样 3 次 `task=none`；派工的 7 次全部完成）——**v0.13.2 已知问题**：入口 agent 约三成轮次不派工，归 prompt 契约（S5.4）而非平台 | 7/10——**已知问题，已归因**：1 次平台缺陷（门 `apply` 15 s 超时把已执行的重启记成 `failed`，遗留 104，#382）；2 次 `task=none` 是入口 agent 从图谱与容器启动时间看出上一轮刚重启过、把同一句请求判为重复——场景设计问题（v0.13.2 的 `task=none` 很可能同一模式），第 2 轮起的请求改为注明"新的请求" | 10/10 | 10/10 |
  | api_observe | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 |
  | ssh_run_approve | 3/10（7 次同一根因） | 5/10（5 次失败 = handler 预校验整单拒绝：Fact 引用元本体类型 I16 ×2、`proposedOperations` 的 `gatekeeperId` 是模型编的 ×3——#211） | **10/10** | 10/10 | 10/10 | 10/10 |
  | ssh_run_auto | 1/1 | 0/1（同上 ×1） | 1/1 | 1/1 | 1/1 | 1/1 |
  | dependency_chat | 10/10 | —（未复跑） | — | 10/10 | 10/10 | 10/10 |
  | make demo | 0/1（Q3 `interrupted`：门在对话后才连接，常驻容器重建撞上 Turn——遗留 44） | 1/1（#210 后：Q1 20 s、Q2 20 s、Q3 62 s，总 402 s 含 267 s 镜像构建，`BUDGET ok`；前两次尝试在 preflight 构建 collector 镜像时 registry ECONNRESET） | — | 1/1（首跑 q2 FAIL：脚本只读 `search` 第一页 50 条，主机 71 个 Container、kernel 不在其中——脚本缺陷，加 `limit:200` 后重跑 Q1 23 s、Q2 24 s、Q3 34 s 全过） | 1/1（工具出错 0、无上游 401；S2 178 次调用约 $0.25，S3 22 次约 $0.04，合计约 $0.30） | 1/1 |

  真实模型一轮把两条 fake 路径永远测不到的平台缺陷逼了出来（fake-llm 的脚本化 Worker 从不附带
  越界断言、fake 场景的门都在首轮对话前接好）——这正是 S5.7 要常态化的原因。
- **对 Conflict 的唯一断言是「采集器跑两遍后为零」**，因此任何**压制** Conflict 的缺陷，
  存在与否验收都表现为通过（§4 第 16 项即属此类）。缺一条「异源矛盾断言 → 恰好一个 open Conflict」
  的正向用例。**PR #136**：`accept_s3.sh` 已加入 `collector_conflict_positive_step`，把这条正向用例
  接了进脚本（`docs/runbooks/host-accept-s3.md` §3/§4）；本条盲区在代码层面已补，但 §2 表格 S3 那行
  的验收证据仍是主机跑通新脚本之前的旧结果，未随此 PR 更新——里程碑状态与证据在下次主机验收前不改。
- **CI e2e 现在跑全部 Playwright 用例**（#151，含审批场景与 Explorer 会话，审批场景在 CI 里播种），
  加上 `accept_s1.sh --lite`；但 S2 / S3 全链路与真实模型跑的场景仍只在主机验收，发版与主机验收
  之间的空窗依旧存在（主机检出在 main（含 v0.4.3），仅 supervisor 镜像是从 #146 分支重建的，内容与合入提交相同）

## 3. 当前波次

**当前阶段（2026-10-10 起）：控制台产品化可用，随后治理 P1 收口**。S10 W1 已全部完成并随 v0.43.0–v0.46.0 上主机（W1 完成记录已移到 `status-history.md`「STATUS 精简归档（2026-12-10）」）；维护者 2026-10-09 定了先把控制台做到产品化可用、再推进总目标，新能力也要说明控制台怎么显示。阶段出口标准（四条都满足才算关闭）：
1. #541（审计剩余 P1）合入，并随下一版（v0.47.0）上主机；**进度**：2026-10-15 合入（6a0c1e4），v0.47.0（tag 57b335b）、v0.48.0（tag 590628d）与 v0.49.0（tag 2a91155）已发布，主机窗口目标是 v0.49.0，按 `release.md` §3.27 一次上主机；**2026-10-16 维护者决定窗口暂缓**，主机仍在 v0.46.0，本条随窗口后移；
2. 一个 PR 收掉「死路 / 403 / 露出接口名」三类问题（含 auditor 看不到也进不去的「待我审批」）；**进度**：#541 收掉了已知实例（旅程 08 四个非所有者角色零 403、零死链；auditor 不再看到「待我审批」；审计与能力显示中文名），剩下的措辞与出路问题见遗留 242；#554 补上了启用步骤的出路（242 ①）与灰按钮原因（244），并让守卫逐处检查（235）；
3. 控制台 DoD 入库、PR 模板加 UX 条目、旅程 08（最小权限）进 CI 且零 403（遗留 212）；**进度**：满足——旅程 08 随 #541 进 CI（web-e2e，四个非所有者角色零 403），DoD 与 PR 模板 UX 条目随 #554 入库（60f9e37）；遗留 212 只剩提示气泡的「技术细节」，不属本条；
4. 本节记「阶段关闭」，剩下的 P2 与字段缺口挂到 S10 W2–W4 的控制台车道。

控制台阶段的「还差什么」与「路线」两段（2026-10-16 的完成记录）已移到 `status-history.md`「STATUS 精简归档（2026-12-10）」。

**S11 目标级执行与平台管理员 Agent**（2026-10-16 立项，#580）：W1（GO1–GO7）与 W4 的 GO 项已完成，W1a 的 E2、E3，W3 的 214、P0b 与 P1-A 至 P1-F 已合入；GO7b 主机结果见 v0.50.0（2026-10-30，遗留 230 的真实目标延后）。逐项进度（2026-10-16 至 11-07 的长段）已移到 `status-history.md`「STATUS 精简归档（2026-12-11）」。排序、依赖与验收以 `global-roadmap-2026-10-16.md` 为准（§4 任务表、§3 总出口、§7 AI 原生核查排期），设计依据 `goal-orchestration-and-admin-agent-plan-2026-10-16.md`，任务拆分 `development-tasks.md` §5i。**W5** 管理员 Agent 代码层待**决策门 D-W5**（维护者：① 明确取代 S10 I-N1 与「代码自修改明确不做」并记入决定；② 有任何 agent 会话都拿不到、由仓库规则强制的审批身份；任一不满足则不开工），通过后再排 AA7–AA10。推迟：E5 / E6、遗留 10、S9 D3、102；E4 已于 2026-12-10 定做（#1739）。同时在跑的车道不超过三条。**阶段出口另加一条**（协调线程 2026-12-11）：遗留 1074 的 A 档登记数为 0（`scripts/guards/tx-external-calls-baseline.json` 可查，#1762 合入时为 12）——**已达成**（#1769，2026-12-11，A 0、B 12）。

**S10 总体（2026-10-04 立项；W1 已随 v0.43.0 发布并上主机，主机验收 S1–S4 通过；W2 起在控制台阶段之后，见上）**：`s10-evolution-plan-2026-10-04.md` §10：决定 1–3 已定（2026-10-04 维护者：平台上必须有 pi 与新发版提醒，升级不做一键；自进化的评测、判定规则在控制台对人透明），4–11 维护者"按推荐"落定；建议 W1 马上开——U0 pi 0.99.2 → 1.0.2 按 `pi-upgrade.md` 核对（不依赖其他决定，可先行；实际升到 1.1.0，#481）、U1 版本感知与控制台提醒（遗留 125）、P0 命名空间不变量（遗留 124，先主机只读预检）、E1 结果归因、K4 隔离纵深单独一个 PR；遗留 126 文档漂移随 U1；连接器接入路径统一在 W2（Fable 独立审查后调整，方案 §11）。任务拆分见 `development-tasks.md` §5h。**2026-10-16 起 S10 W2–W4 未开工的项按 S10 方案 §12 并入 S11（见上段），设计依据不变。**

更早的波次（W5 起至 S9、复审修复波次 0–5 与收尾波次的完成记录，按时间先后）已移到 `status-history.md`。

**下一阶段（已定，未开始）：「收敛与真实信号」**（维护者 2026-11-17，#1399）：S11 记关闭之后开始，新增机制只收 RS2（开工前基线推广）与 RS3（事后反证最小版）；出口五条与 RS1–RS6 见 `global-roadmap-2026-10-16.md` §6。**RS1 第一条真实旅程**：负责人维护者，与下次主机升级同一个窗口开始（具体日期未定；旅程名与涉及的系统只记 `docs/private/`），检查点 = 开始后 3 周、累计 10 个以上真实目标；开始时在本节补开始日与检查点日。阶段开始时合并线程在 §4 记下当时的开放遗留总数。维护者 2026-12-03 加两项进本阶段：定时任务（TR，第一版含「给智能体一段话」编译成一步只读目标、入口智能体可提议）与对话附件（AT），其余新机制仍不收；GO19 是阶段之后第一项（`ai-native-architecture-review-2026-12-03.md`，#1682、#1686）。RS1 的检查点顺延，见 §2「主机」行。

**两条车道**（2026-12-03，#1684，dev-loop §2.1）：主线车道（内核、凭据、闭环）与控制台车道（另一账户，前端重构 #1659–#1679 与遗留 657）。开工前用 `scripts/claims.mjs` 认领；`pr-gate` 只认仓库所有者给 `delegableSeats`（ux）以外席位的裁定，协作者的 PR 不能用 `--steward`，门脚本必须和 main 一致；巡检报控制台车道等主线席位的 PR。三份热文档仍只由合并线程写，控制台车道 PR 的交接一节随成批记录写。巡检还查控制台车道近 7 天合入的 PR 有没有主线席位在合入 head 上的裁定；e2e 定位器基线归 ux 席位，带 `ratchet-raise` 的 PR 另要 host-ci（#1690）。**2026-12-04 控制台车道暂停**（#1701，`loop.json` `lanes.console`），协作者名下的 PR 由主线接手、当天合完；控制台的新视图由后端作者同 PR 或紧接 PR 做。

**定时任务与后端跟进**（2026-12-11）：定时任务 TR1–TR4 与控制台都已合入（#1705–#1726、#1754–#1756、#1759，C-006 关闭），TR 线剩 TR5 与上主机实战（按 12-03 决定，功能补齐后统一上）；完整通知页（#1719）与按天用量 CB8（#1757、#1758）已合。对话附件 AT0–AT3 的代码都已合（#1730–#1738、#1744、#1745），AT3 关闭待 main 上真实模型预演（并进阶段收尾那轮付费回归，提前跑由协调线程或维护者发起），AT4 已完成（#1760、#1761、#1772–#1777，文档开关默认关）；1074 的 A 档已清零（#1764–#1769）。下次发版前必须关的 P2（1064、1065、1066、1068、1070，加 1071）已全部关闭（#1746–#1750）。X8（1050，定时任务只读运行默认能出公网）要在 S11 阶段出口前由协调线程定。带演练的 PR 进合并门前，合并线程和别的合入方约好空档，免得 60 分钟的演练被顶落后重跑。

其他在途：S9 D3 干净主机安装首跑**推迟**（2026-10-02 维护者：暂无干净虚拟机，先不测；`development-tasks.md` §5g）。

## 4. 遗留清单

每条要么链接到关闭它的 PR，要么标明归属波次。关闭遗留的 PR 必须同时改本表；每次发版后已关闭的行整行移到 `status-history.md`「已关闭遗留」，按编号查（2026-11-27 起，不再等阶段收口）。
级别沿用复审口径：P1 破坏不变量 / 授权 / 可靠性；P2 加固与运维正确性；P3 语义与文档漂移。
P3 分两档（维护者 2026-11-17）：「一律登记」不变，2026-11-17 起新登记的 P3 在状态列写明「阶段内处理」或「挂起」，挂起的附一句理由；归哪一档由协调线程在过程中判断。默认尺度：用户可见的错误行为，或削弱不变量、隔离、凭据路径、审计的进「阶段内处理」；测试缺口、注释与措辞、内部重复、没有观察到影响的性能问题进「挂起」（`global-roadmap-2026-10-16.md` §6「遗留的流入」）。2026-11-28 起评审席位的可选建议默认只写在 PR 评论里并带主题词，不登记成遗留；满足登记条件的才登记，因主题词第二次出现而登记的行写 `topic=<主题词>`（维护者 2026-11-28 决定，`runbooks/dev-loop.md` §4）。

| # | 项 | 级别 | 归属 | 状态 |
|---|---|---|---|---|
| 10 | `extension_ui_request` 子协议；Trigger；CLI help 清单解析 | 功能缺口 | P5（S10 不动；重启条件：S10 决定 5 选 b 或门驱动采集立项，`s10-evolution-plan-2026-10-04.md` §7.1） | 开放（记债，2026-09-27 C9 复核：三项仍是 P5 功能缺口、代码里无实现痕迹——2026-09-16 维护者定"P5（Trigger、`extension_ui_request`、CLI 清单解析）与 E7：不动"（`development-tasks.md` §S5"明确不做"），2026-09-19 S6 收尾复核保持；不属于收尾波次 C0–C10 任何一项（均是面向未来场景层的功能缺口，非现有系统缺陷），继续按该决定记债，不指派车道）；2026-12-03 Trigger 的定时一半已排进本阶段（TR，#1682）；2026-12-04 由后端跟进方案第 5 节接手（#1685），TR1、TR2 已合入（#1705、#1707） |
| 48 | 图谱页依赖的内核缺口：`traverse` 线上无 `direction` 且只回 id（页面改用 `state_at`）；无批量 Object 读（邻居名称 N × `get_object`）；`list_conflicts` 无对象 / Fact 筛选；观察窗口无能力暴露（页面写死 2h）；`GateInstanceWire` 只有 `enabledWorkspaceCount` 无工作区列表；`list_skills` 无 `markdown` / 无 `get_skill`（Skill "编辑"无法预填）；`propose_skill` / `propose_procedure` 无家族 id（"编辑"= 复制成新家族）；`list_grants` / `list_principals` / `list_skills` / `list_procedures` / `list_worker_definitions` / `list_tasks` 无分页 | P3 | S8 W1-C；② 已由 S11 W1a E2-0 关闭（#764），① 记债（`s10-evolution-plan-2026-10-04.md` §7.1） | 部分关闭（大部分已关闭，2026-09-24 PR #243：`traverse` 方向与邻居名称、批量 Object 读并入 `resolve_refs`、`list_conflicts` 对象 / Fact 筛选、`GateInstanceWire.enablingWorkspaces`、`get_skill`、六个 `list_*` keyset 分页）。仍开放，记债（2026-09-27 C9 复核，均不属于收尾波次 C0–C10 任何一项）：① 观察窗口无能力暴露——内核确实没有固定"窗口时长"字段（`not_reobserved` 由每轮 `submit_observations` 的 `window.complete` 驱动，不是一个可读的持续时间），S6-D 上线时已把控制台写死的 2h 记为"内核缺口，记录未绕过"的已知边界（不是新问题）；"按每个 Source 最近完整窗口判断"（原计划的 W3 图谱 G1–G3）在后续 S8 W4 / W5 的旅程与页面车道里未被拾起，无当前 owner，P3 且非正确性问题（图谱页新鲜度着色本就标注近似），继续记债；② `propose_skill` / `propose_procedure` 无家族 id——写路径领域变更，2026-09-24 W1-C 立项时已按决定 F6 排除在 S8 之外，之后也未被任何后续波次接手，排入 S11 W1a，语义按 S10 决定 10（2026-10-16 协调方据 `global-roadmap-2026-10-16.md` 更新）。② 关闭（#764，1317f47，S11 W1a E2-0：带族 id 提议同族下一版本），整行只剩 ① 记债 |
| 49 | 前端体积：@fontsource 附带 201 个未用 `.woff`、CSS 因 204 条 `@font-face` 涨到 275 KB（`dist` 13 MB）；`style-src` 仍需 `'unsafe-inline'`（83 处 `style={{…}}`）；主 JS chunk > 500 KB 的 Vite 警告（S6 前已有） | P3 | S8 W1-A；余项随 S10 W2–W4 控制台车道（`s10-evolution-plan-2026-10-04.md` §7.1） | 部分关闭（2026-09-24 #250 路由拆分：入口 806 → 37 kB，Vite 警告消失；2026-09-25 #281 只打包 `.woff2`，`dist` 14 → 6.8 MB）。仍开放（2026-09-27 C9 复核，现状核验：`pnpm --filter @nexttime/web build` 显示 `platform` 分块已到 562 kB，比记录的 522 kB 更大，仍超 500 kB 警告线；`packages/web/src` 里 `style={{` 131 处、分布在 50 个文件，未见减少）：`platform` 分块过大——转入收尾波次 **C4b**（C1 / #353 已合入但未拆该分块；vite 大版本升级时按路由再拆 `platform` 分块，一并处理），不单开新项；行内 `style` 分布在对话 / 图谱 / 审计等多个不在 C1 范围内的页面，无单一车道认领，记债（P3，非阻断——`style-src 'unsafe-inline'` 已是既定现状，随后续页面逐个迁 kit 顺手清理，不单排期）。**`platform` 分块部分已关闭（2026-09-27 #367 合入，CI 全绿）**：`platform` 分块 562 kB → 移除 `vite.config.ts` 里把九→十一个 `components/platform/*Page` 强并成一个 `platform` chunk 的 `manualChunks` 规则——每个 platform 页面在 `routes.tsx` 早就有自己的 `React.lazy(() => import(...))` 边界，去掉强并规则后交给 Rollup 默认的按动态 import 分包，退回一页一个 chunk（最大 `PlatformModelsPage` 35 kB），不再需要手工再拆。复核时另外查实一个更严重的隐藏问题：该强并规则连带把 `zod` / `@nexttime/shared` 这类 eager shell 也要用到的校验代码塞进了 `platform` chunk，导致 Vite 在 `index.html` 给 `platform-*.js` 打上 `modulepreload`——每次打开页面都会预取整个 562 kB，不止访问 `#/platform/*` 时。改法验证：首屏 eager + modulepreload 总字节数从约 858 kB（index 51 kB + vendor-react 142 kB + vendor-radix 102 kB + platform 562 kB 被预取）降到约 532 kB（index 288 kB + vendor-react 142 kB + vendor-radix 102 kB，不再预取任何 platform 代码）——`index` 自身变大是因为它现在直接内联了本来就该它用的共享校验代码，总量反而降了。`.woff2` 字体与行内 `style` 两项状态不变，仍如上。；2026-10-02 复审：行内 `style` 计数 131 → 136 |
| 53 | S6 实施会话在本机留下的残留（2026-09-19 收尾复核：均不含产物、可随时重建；收尾会话的策略不允许删除本机对象，留给维护者）：① 11 条 `s6/lane-*` 本地分支——逐条 `git cherry` 核实其提交全部 patch-equivalent 于 `s6/console-completion`（唯一例外是 web-console 能力表带冲突标记的那版，已被后续提交取代），可直接删除；② 本机 e2e 栈的 5 个 `nexttime-ai-*` 镜像与 4 个匿名卷；③ 实施会话 scratchpad 里 e2e 栈的 `nexttime-data/` 数据目录，子目录归 root / 10001 / 999，无免密 sudo，需 root 辅助容器删除；④ 收尾会话为跑库集成套件起的临时容器 `nexttime-test-db`（`scripts/test-db.sh`），若收尾会话未能删掉则手动删 | — | 本机运维 | 部分关闭（2026-09-27 C9 复核：①已确认关闭——`git branch -a` 核实本机检出里已不存在任何 `s6/lane-*` 或 `s6/console-completion` 分支；②③④（e2e 栈遗留镜像与匿名卷、实施会话 scratchpad 的 `nexttime-data/` 目录、临时容器 `nexttime-test-db`）本次复核在隔离 worktree 会话里无 `docker` 可用，未能验证是否还在，继续记本机运维债——维护者本机自查：`docker images \| grep nexttime-ai`、`docker volume ls -f dangling=true`、`docker ps -a \| grep nexttime-test-db`，确认后删除；均不含无法重建的产物，`nexttime-data/` 目录仍按原注释归 root / 10001 / 999 多个 uid，需一次性 root 辅助清理） |
| 102 | 备份只在本机：`backups/` 与 `pgdata/` 同在主机根 LV，主机或磁盘丢失即备份一并丢失；`files-*.tgz` 含供应商 API key（遗留 58），异地转存需按密钥材料加密 | P2 | 推迟 | 开放（推迟，2026-10-01 收尾波次 C10 记录；2026-10-02 维护者决定**异地备份先不做**。现状：compose `backup` 服务每日 dump + 打包、各留 7 份，发版前 dump 留最新 3 份，`check-backup-freshness.sh` 是发版应用第一步，恢复路径已在主机实测（#373）——覆盖误操作与升级失败，不覆盖主机或磁盘整体丢失。重开时要定：放哪（NAS / 对象存储）、按密钥材料加密（`files-*.tgz` 含供应商 key）、保留几份） |
| 123 | P3 98 条（§6，未复核）与 30 项待维护者决策（§7，★ 8 项阻塞波次 1）；含遗留 85 的回归网不在 CI 跑、遗留 58 同类（~~`gate-host/` 未备份，L9-3~~：#1750 随 1070 关闭）、~~遗留 25 的复现尾巴没做~~（#626 关闭：前面测试文件留下的 outbox 积压）、`platform_status.backup` 硬编码"未配置" | P3 | S10 遗留线：11 条车道挂到 W1–W4，前置与隔离纵深项进 W1（`s10-evolution-plan-2026-10-04.md` §7.1） | 开放（30 项决策已于 2026-10-02 落定，见 `code-review-2026-10-02.md` §7）；**2026-10-04 复核**（#471，`code-review-2026-10-02.md` §6.5）：98 条中 7 条已修、1 条已过时、89 条仍为 P3（12 条部分已修）、1 条升 P2——`/ws` 认证前无帧大小 / 超时 / 排队上限，未登录即可耗尽内核内存，已由 #472 修复（单帧 1 MiB、10 s 认证期限、认证前队列有上限；agent-host 内部链路保留大帧）；剩余 89 条按 §6.5 的 11 条按文件划分的车道（K1–K4、R1–R2、W1–W3、S1、D1）留作待办；**S10 K4**（#478，core 0042）：L4-11 余项（definer 函数信任调用方给的 `p_workspace_id`）与 L4-13（同一 Gatekeeper 可有两条门实例关联）关闭；L5-16（人类主体必有 user 的库内约束）推迟，理由见 `development-tasks.md` S10 实现说明 / K4；L1-14 余项（`register-gatekeeper --publish` 补审计）随 W2 P0b；L5-9（`report_turn` 不核对 `started_by`）在出现工作区可见聊天时升 P2；收尾波次关闭：通用图读取泄露草稿 Operation（#467）、`update_operation_description` 无角色限制（#469）；跟进（收尾波次）：`sources` 无上限增长（每个 WorkerRun 注册自己的 Source，无人删除；2026-10-08 E1 复核：每个写入的 run 一个 Source 是遗留 16 的溯源语义所需，收住要靠 core 侧保留 / 归档策略，转 core 车道，不在 E1 关）；#407 之后 operator 的"总是允许"一律 403，应按其在该门的授权判断；`gate-host/` 仍不在 `backup.sh`；`causal_chain` / `decision_impact` / `explain(activityId)` 与 Explorer 溯源端点没有 viewer 过滤（需先拿到已被隐藏的 id）；目录的发布 / 弃用按钮可按 `proposedBy` 隐藏；`publishOperation` / `updateOperationDescription` 在未加锁的读上判权（窗口很小）；#472 之后：已认证的 `/ws` 仍无每连接消息速率上限，单个来源的连接数上限应放在 caddy；L5-12(a)（agent-host 桥截断门输出）落地后 `/internal/agent-host` 的 100 MiB 帧上限可降；#407 临时抬高的 copy-guard 基线 `approvals.uuid` 已随 L8a-10 的修复（#446）降回 0；波次 5 落实 D-21 / D-26（#455）、D-24（#460）、D-28（#461，`platform_status.backup` 不再硬编码"未配置"）与 L10-8…L10-14 文档漂移（#457）；跟进（波次 5）：通用图读取（`search{objectType:'Operation'}`、`get_object`、`traverse` 节点详情、`explain`、`state_at`）仍向任何成员与 agent Handle 返回草稿 Operation 对象，需要在 `substrate/graph` 加元本体过滤；`update_operation_description` 无 `minRole`，任何成员可改任何 Operation 的描述；主机上积累 18 个 worker-runtime 镜像，需要镜像保留策略；`apply-release.sh` 预建备份标记需要 root 写 `backups/`（当前主机文件已存在，无影响）；跟进（波次 4）：~~`turn-terminal.integration.test.ts` 的"Stop before TurnStarted"在 CI 偶发 5 s 超时（重跑通过，与改动无关，需加长超时或改确定性等待）~~（#626 关闭：根因是前面测试文件留下的 outbox 积压，在该文件 beforeAll 清掉）；审批"历史"页不随推送刷新（L8a-15）；~~`list_ontology_versions` 的 keyset（毫秒级 `created_at` + 族 id）对同族同毫秒的版本不唯一~~（#477 关闭：keyset 加 `version`）；`WsClient.reconnect()` 重新订阅聊天失败时可能在 socket 仍开着时再排一次重连；冲突值比较对键序敏感；`governance/approval/routing.ts` 模块注释仍说它供 `get_action` 读取；范围匹配 SQL 有四份副本；`isWorkspaceOwner` 无生产调用方；一个工作区级 `requesterCanApprove: true` 仍跨所有门生效（D-15 只管自动批准）；R-37 之后 `invoke_worker` 的子 Handle 仍可能列着已被收掉的门（调用时被拒、工具列表里也隐藏，不授予任何能力）；收回 Grant 只吊销入口会话，运行中的 Worker 与 MCP Handle 靠调用时拒绝；入口 agent 的工具列表是静态的（L5-7），auditor / member 会看到调用即 403 的工具；跟进：`scripts/guards/i18n-pairs.mjs` 在 `ci:guards` 里但 CI 从不跑（同 validate-compose 曾经的缺口）；R-58 的双重 spawn 被 `tasks_retry_count_check`（`retry_count <= 1`）挡住过，实际只有"取消后仍重试"是真缺陷；跟进（波次 2 代理的范围外发现）：`report_turn` 不核对 `started_by`（工作区可见的聊天里别的成员能结束他人的 Turn）、~~嵌套 Worker 的 Task 没有 Turn 归属（条目落到用户最新的聊天）~~（#480 关闭：继承根 Task 的 Turn）、`entry.ts` 跨 Turn 不重置 `latestTurnSummary`、`interruptStaleRunningTurns` 不入队 `TurnCompleted`、Turn 的 `message` 与 `turnEnded` 并行落库无序、`shared/src/transitions.test.ts` 含 NUL 字节被 git 当二进制、`endpoint_is_platform_gate` 缺 WS 错误映射；跟进（波次 3）：D-29 的按 WorkerDefinition 开启供应商侧工具未做（需给 WorkerDefinition 加字段、内核签 Handle 时写进 scope，属领域 schema 变更，在此之前一律剥离）；~~`CAPABILITY_HANDLE` 仍以容器 env 传入（R-24 后续）~~（#524 关闭：Handle 不再进入容器；code-review L6-18 与 R-24 中「运行中的 Handle 可被 inspect」一并关闭）；~~R-29 为让 v0.38.x 的回归套件在新 schema 上通过，保留"工作区事务可改自己工作区的 `ontology_enforcement`"这一个例外，可逆性探针基线越过 v0.38.x 后删掉~~（#477 关闭：core 0041）；~~L4-11 余项（security-definer 函数信任调用方给的 `p_workspace_id`，`find_active_fact_for_identity` 可跨工作区读 links）~~（#478 关闭：core 0042）；L5-16（人类主体必有 user 的 CHECK，会破坏现有测试）；`disable_principal` 不把会话标为 revoked；CLI `issue-service-handle` 不按角色收窄；`register-gatekeeper --publish` 不写审计；改密码页提示仍写死 8 位；~~`anthropic-beta` 白名单绑定 pi 0.99 的取值，升级 pi 时要对照~~（2026-10-08 随 U0 #481 对照了 pi 1.1.0：白名单加 `inline-tools-2026-09-15`，并按同一 R-30 规则过滤 Anthropic 消息里新的内联工具定义，见 `pi-upgrade.md` §2.5）；R-33 的新签名流程下次发版第一次真跑（看 11 路 digest、扫描、主机 `verified=1`）；混沌脚本参数改为 key 文件路径；**P0b**（#620，a2c5a4e）：CLI `register-gatekeeper` 已移除，L1-14 余项与「`register-gatekeeper --publish` 不写审计」关闭 |
| 125 | 平台没有版本感知：每晚 `pi-drift.yml` 对上游新版通过时只写 job summary、不开 issue，`pi-drift.json` 无人消费；控制台按 E3 不出网，「pi 运行时」卡片只比较本版内置与在跑镜像；内核不知道有没有更新的平台发版。上游 pi 1.0.0–1.0.2 已发布三天，平台无任何提醒 | P2 | S10 W1 U1 | 待主机：代码已合入（#479，2026-10-08）：CI 发布 ReleaseChannel 记录、漂移成功路径开 `pi-upgrade-available` issue、主机 `update-feed`、内核 `platform_updates`、控制台三处提醒；#489 处理复核 nit（陈旧原因由内核给出、迁移窗口用 `previousVersion`、读取端前向兼容）；主机验收（`runbooks/operations.md` §16 的四种状态）后关闭 |
| 127 | 已接受风险：worker 的 `runsc` 注册为 `--network=host`（为解析 Docker 内嵌 DNS），gVisor 的网络层走宿主内核栈，隔离弱于默认 netstack；容器仍在 Docker 分配的 netns 里 | P2 | 已接受（不排期） | **已接受**（维护者 2026-10-08，`runbooks/host-worker-runtime.md` §16）。补偿控制：`workers` 网络 `internal: true`，出网只能经 egress-proxy，未登记来源按 unknown-source 拒绝——依赖 `EGRESS_DENY_UNKNOWN_SOURCE=1`（compose 默认）。证据：`accept_s2.sh` 断言未登记容器经代理出网得 403（`step6-unregistered-source-denied`），S2 绿即说明该开关没被关掉。重新评估：gVisor netstack 能解析内嵌 DNS，或改为给容器显式配 DNS 时 |
| 129 | agent-host 崩溃且不再发 `turnEnded` 时，`report_turn` 不再把 Turn 补成 `completed`，改由重启后的 abandon 路径以 `interrupted` 结束 | P3 | 已接受（不排期） | **已接受**（#493 审查记录，2026-10-08） |
| 130 | `AgentRuntime.ownsTurnEnd` 读进程内状态，依赖内核单进程；内核水平扩展前需要重做（例如持久化的 Turn 所有权） | P3 | 内核水平扩展立项时 | 开放（#493 审查记录） |
| 131 | runtime 持有 Turn 时，`report_turn` 的 summary 可能晚于 `TurnCompleted` 提交；目前没有 consumer 读这个字段 | P3 | 有 consumer 依赖该顺序时 | 开放（#493 审查记录） |
| 132 | pi 升级的两处检查缺口（#481 审查记录）：① pi bundle 的 anthropic chunk 里 `*-YYYY-MM-DD` 形式的 beta 常量没有与 `FORWARDED_ANTHROPIC_BETAS` 对照的静态检查，pi-drift 的兼容测试覆盖不到 U0 真正需要适配的那一处；② 镜像 label 的 `PI_VERSION` 构建参数不受构建断言约束（#481 之前就有） | P3 | S10 U2（运行时一致性套件） | 开放：① 差集非空即红；② ARG 提前，断言为 `dev` 或等于已装 pi 版本 |
| 139 | 验收 fixture 仍在主机构建（#513 审查记录）：S2 的三个裸 fixture（sshd / openapi / mcp）和 fake-llm 在主机 `docker build`，sshd 那层 `apk add openssh-server` 在构建缓存不在时（新主机、清过 builder 缓存）访问 Alpine 源——验收仍剩的出网点；`apply-release.sh` 不构建 `test` profile、`accept_provider_up` 不带 `--build`，`deploy/fake-llm/server.mjs` 改了以后主机上的 fake-llm 不会随发版更新（自 2026-09-17 未改，目前不影响结果；staging 每次现场构建） | P3 | 下一波 | 开放：fixture 与 fake-llm 作为签名镜像随发版发布、验签、预拉（`publish-images` 矩阵 + `pull-images.sh` 认 profile 名） |
| 141 | 窗口内的 `--pull` 仍要对每个已预拉镜像在线验签（GHCR 签名 + Sigstore TUF / Rekor），主机出网差时这一步可能拖慢或失败（#516 审查记录）。待评估的想法（未决定）：验签离线化，例如预拉时保存 cosign bundle，或预拉时记下已验签的 digest 记录、窗口内只核对本地 digest——后者引入一份需要防篡改的状态，要和 #513 不缓存验签结果的理由一起权衡 | P3 | 下一波评估 | 开放（想法，未决定） |
| 148 | ssh 门策略表的规则是非锚定正则，在整行里查找，例如 `uptime` 的自动批准规则会覆盖 `reboot; uptime`，`^show\b` 会把 `show x; reboot` 归为 observe（#501 实测）；拒绝型前缀规则（如 `^rm -rf\b`）依赖这种查找，不能简单锚定。`command_pattern` 那一半已由 #1346 关闭（整条匹配，见遗留 195）；是否触发取决于运维写的正则，属推断风险（#515 相邻发现） | P2 | 下一波 | 已关闭（#1687，2026-12-03 合入，004ba11，release.md §3.240：整行和每段都分类、取最严，段里放行型规则只从段首命中，拒绝型任何位置命中都算；模板参数引用的问题见遗留 1006） |
| 150 | 控制台"能选不打"仍需后端的缺口（#517 记录）：普通 owner 添加成员时的用户查找需要 owner 范围的 `lookup_users`；auditor 的 `list_principals` 属角色权限变更，待定；`create_connection` 注册、没有实例的门的出网主机需要 `list_gatekeepers` 带 `targetHost`；从 OpenAPI `securitySchemes` 生成凭据模板 | P2 | 控制台整改排期 | 部分关闭（owner 范围的用户查找由 #1556 关闭，e41c462：`lookup_users`，core 0064，release.md §3.209；控制台「添加成员」改成按登录名或显示名查找并点选由 #1561 完成，de711e0；开放：auditor 的 `list_principals`（待定）、`list_gatekeepers` 带 `targetHost`、从 OpenAPI `securitySchemes` 生成凭据模板） |
| 151 | llm-proxy 管理接口加固（#517 审查建议）：`/model-probe`（以及 `/test`、`/model-discovery`）没有按操作者的单飞或在途上限；`LlmProviderUpstreamBaseUrlWireSchema` 没有长度上限，超长 URL 会让内核拒收审计行（审计 details 上限 4096 个字符，按 UTF-16 单元计，proxy 自己的日志仍在）；`errors.ts` 的 `CODE_TITLES_ZH[code]` 仍按动态 key 查普通对象（code 来自自家服务，实际触发不了） | P2 | 下一波 | 部分关闭（#521：三个接口按管理员限流，同时 2 个、排队 4 个、每分钟 60 次上游调用，超出 429；`CODE_TITLES_ZH` 已改为按自有 key 查。#1409，978d23c：上游地址上限 1024 字符，上游地址与模型 id 不得含控制字符或孤立代理项，发给内核的审计行都收在上限之内（新建行的模型 id 按整行预算列出前缀、其余计入 `modelsOmitted`，仍超限时从最大的字段开始去掉并记 `detailsOmitted`）；仍开放：限额暂不能配置） |
| 157 | Worker 提议只计数、不改写：提议的 Operation 参数与 Skill 正文保持原样（批准的就是将要执行的），若含 Handle，批准后 execute 会把它发到目标系统，Skill 发布后会注入以后的 agent 上下文。做法：用 `scrubSecretValues` 数出形似凭据的值，记在草稿与 `worker_result` Activity 元数据上，控制台审批卡红色显示"提议内容含 N 处疑似凭据"；有命中时是否禁止批准是治理决定，归维护者 | P2 | 下一波 | **部分关闭**：#526 落地了治理决定（N > 0 须「已核对凭据」才能批准或发布，审计记 N，含凭据的参数不自动批准）；#524 应用到主机后（governance 0018 执行后；主机现在是 v0.43.0，此刻库里有效期内的入口 Handle 副本仍可用）这些表里的容器 Handle 副本失效（0018 吊销，新签的只在原容器地址有效），剩下的风险是用户粘贴进去的 bearer 副本（`issue_handle` / MCP / service Handle）。仍开放：内容本身不改写；下次主机窗口用 `release.md` §3.15 A 的只读 SQL 计数，结果记 `docs/private/` 后再定优先级 |
| 158 | 流式脱敏每个分段都重扫所扣的文本：分段很碎时总工作量是"所扣长度 × 分段数"（200 KB 对抗文本按 8 字符分段累计最慢 261 ms，单次 push 不到 1 ms，不会卡住事件循环），可改为只回看最长模式长度的增量扫描 | P3 | 不急 | 开放 |
| 160 | 验收脚本没有断言工具调用记录真的落库：v0.44.0 候选的真实模型轮（run 37967640336，main c559cbc）全过、dependency_chat 10/10，但没有任何脚本检查 Turn 结束后 `chat_messages` 里有 `role='tool'`、`kind: 'tool_call'` 的行，目前只靠发版后的人工核对（`release.md` §3.15 B）。做法：S2 脚本在一次带工具调用的 Turn 之后断言至少一条记录，且工具名、状态与实时事件一致 | P2 | 下一波 | 开放（v0.44.0 主机人工核对 §3.15 B 通过，2026-10-10；脚本断言仍未做） |
| 164 | 工具调用行的 UX 细节（#523 审计 P2 2–5）：截断或非 JSON 的长单行预览只能横向滚动，应 `pre-wrap`；「未完成」但有参数的调用没有说明为什么没有结果；起止时间只到分钟，应显示秒或耗时；"权威记录在审计页"的链接没有按本轮过滤，需要后端先支持按 Turn 过滤审计 | P3 | 控制台整改排期 | 部分关闭（#667，2a978da：①②③ 关闭；④「权威记录在审计页」的链接按本轮过滤需要后端支持按 Turn 过滤审计，开放） |
| 166 | `platform_status` 没有来源绑定的健康状况与绑定数，控制台运行状态页无法显示「凭据来源绑定：正常 / 绑定文件不可读」（#524 §8 第 4 项的后端缺口） | P3 | 随控制台整改 | 开放（#524 记录） |
| 167 | 回滚后再升级：回滚期间旧内核签的入口 Handle（无 `hld`）在 `control` 网络出示时 llm-proxy 认到过期为止（≤ 24 h）；内核按会话种类拒绝、`workers` 来源也拒绝，llm-proxy 的模型路由不经 caddy 暴露，只有被攻陷的 `control` 网络服务能利用。需要时手工再跑一次 0018 的语句 | P3 | 已接受（不排期） | **已接受**（#524 记录） |
| 168 | 控制台跟进 #524（#524 §8 第 1–3、5、6 项，归「控制台前端易用性整改」）：Handle 列表显示类型（容器绑定 / 持有者保管）、签发与到期时间、撤销；签发期限做成预设选择（1 / 7 / 30 天，service 另有 90 / 365 天）、默认最短；审计页给 `principal.container_handles_revoked` 中文标签带 `revokedHandleCount`；对话里「未绑定」被拒映射为「智能体正在重新连接平台，请重试」；连接 pi / Claude Code 的说明写明 `issue_handle` 只供平台外客户端 | P2 | 控制台整改排期 | 部分关闭（#667，2a978da：签发期限预设、吊销计数、`issue_handle` 只供平台外客户端的说明关闭；内核的 Handle 列表与撤销由 #1539 关闭，3b1657a：`list_handles` 列出代表自己的 Handle（持有方式、会话种类、签发和到期时间、能力），owner 另看服务账号的（不含平台内部服务主体），`revoke_handle` 撤销 bearer Handle 及同一会话下的全部 Handle；「未绑定」被拒的提示由 #1545 关闭，5dae7cc：llm-proxy 和内核对没有绑定的地址回 401 `unbound_source`，对话里显示「智能体正在重新连接平台」；控制台的列表与撤销由 #1547 完成，61031ca：「我的账户 → 会话凭证」按会话列出代表自己的 Handle，平台外客户端持有的可撤销，「成员与授权」给 owner 列出服务账号的并可撤销，审计员只读；内核的会话短编号与签发备注由 #1549 完成，cc36427；控制台显示短编号和备注、签发时写备注由 #1558 完成，74514ef；开放：`list_external_runtimes` 显示备注和短编号（遗留 904）） |
| 170 | 「窗口前排空 Worker」靠人记：`apply-release.sh` 在 `--pull` / apply 之前不检查运行中的 `label=nexttime.role=worker` 容器。建议有就拒绝，除非显式带参数 | P3 | 主机脚本下一波 | 开放（#524 记录） |
| 171 | 可选加固：kernel、llm-proxy、egress-proxy 在 `workers` 网络上没有固定地址，平台服务理论上可能分到崩溃 Worker 留下绑定的地址（目前不可利用：绑定只给 supervisor 起的容器用，平台服务不走来源绑定）。做法：固定平台服务地址并用 `ip_range` 隔开 Worker 动态段 | P3 | 不排期，随网络调整 | 开放（#524 记录） |
| 172 | 疑似凭据检测的已接受漏报：编码或拆开的密钥（base64、字符串拼接、逐字符分行）与没有模式能认出的自由文本裸密钥（如 CLI 模板里的 `mysql -phunter2`），以及只出现在键名里的密钥；误报（`secretRef`、`passwordMinLength: 8`、`accessKeyId` 等）代价是多勾一次 | P3 | 出现真实漏报再议 | **已接受**（#526 记录） |
| 173 | 发布面只在第一次被拒后才知道 N：草稿行不带计数，`publish_*` 先 400 再提问。建议 `list_*` 的草稿行带 `suspectedSecretValues` 与字段路径，让发布面提前显示 | P3 | 控制台整改排期 | 开放（#526 记录） |
| 175 | observe 类 Operation（`observe_operation` 与 `request_action` 的 observe 分支，Handle 范围内按设计免审批）参数里的疑似凭据会原样经门发到目标系统：与二次确认同一风险类，但不在 2026-10-09「二次确认」决定的 approve / publish 范围内。统筹 2026-10-09 已定：observe 调用把疑似凭据数 N 与字段路径记入审计；值模式命中则拒绝调用（typed 400，告诉 agent 不要传凭据，门会自己注入）；只是字段名命中的只记录、不拒绝。与遗留 180 同一个内核 PR，进下一版 | P2 | 下一版 | **已关闭（#532，40b6c9e，未发版）**：observe 两个入口共用 `reviewObserveParams`，只拒高置信字面凭据（PEM、JWT、厂商前缀密钥、字面 `Bearer` / `Authorization: token`、能解码成 `user:password` 的 `Basic`、URL 字面密码，`$VAR` 占位符放行），400 `credentials_in_observe_params`；其余可疑值放行并在审计记 `credentialReview {suspectedSecretValues, suspectedSecretPaths}`。门侧结构守卫：`http` 门拒绝落到门拥有的 header、凭据 query、cookie、binding 固定 query（不分大小写）上的参数（403 `operation_refused`，分页游标按名豁免），`importOpenApi` 不再声明这类参数，MCP transport 不跟随重定向。发版前只读核对见 `release.md` §3.20。后续 J / K（188 / 189）、L–P（195–199）|
| 176 | 本体发布不数疑似凭据：类型 schema 的描述是 agent 可提议、会进 agent 上下文的文本，不在 #526 范围 | P3 | 下一波 | 开放（#526 记录） |
| 177 | WS 错误映射不带 `details`：`credentials_review_required` 经 WS 返回时没有 N 与字段路径（目前没有控制台发布面走 WS） | P3 | 有 WS 发布面时 | 开放（#526 审查记录）；#532 起同样适用于 `credentials_in_observe_params`（WS 只给 message，字段路径在 message 里） |
| 179 | 其余从 Docker Hub 匿名拉的镜像（#528 同类缺陷清单第 4–6 项）：服务 Dockerfile 的 `FROM node:24-bookworm-slim`、`caddy:2.10`、`alpine:3.20`（只钉 tag；必过 `web-e2e` 构建与发布构建都受同一限流影响）；`publish-images` / `image-scan` 的 setup-buildx 拉 `moby/buildkit`；预发 / rehearsal 路径（`staging.yml` 的 `alpine:3.20`，compose 里的 `tecnativa/docker-socket-proxy`、`postgres:17-alpine`、`curlimages/curl`）。换来源等于改发布供应链，要先定基础镜像钉 digest 与定期更新的方案，再选镜像到 GHCR 还是给构建配 registry mirror | P2 | 下一波 | **已关闭（#531，731d3a8）**：仓库拉的第三方镜像全部列入 `deploy/image-mirrors.json`（10 项，钉 digest），`image-mirror` 按 digest 复制到 `ghcr.io/btnalit/nexttime-mirror-*`，消费方按 digest 引用副本，守卫 `scripts/guards/image-mirrors.mjs` 拒绝 Docker Hub 拉取（改前 60 处，改后 0）；`image-scan` 手动运行（run 38003069172）经 BuildKit 副本构建并扫描全部 10 个镜像通过。仍引用 Docker Hub 的只有 v0.44.0 及更早 tag（staging 基线由 runner 的 registry mirror 覆盖，主机回滚见 `release.md` §3.19）。旧包 `nexttime-ai-ci-mirror-pgvector` 已无引用，可在 GitHub 包设置里手动删，不阻塞。定期升钉见 181，守卫缺口见 182 |
| 180 | 审计里的参数副本脱敏不全（审查 #493 发现）：`dispatch.ts` 写 AuditRecord 前的 `redactSecrets` 只按值模式匹配，没有用 #526 共享的字段名规则（`namesASecretField`），名字是密钥名、值不像密钥的参数会原样入审计；人通道（控制台）的参数完全不脱敏，人粘贴的密码原样进审计。与遗留 175 同一个内核 PR | P1 | 下一版 | **已关闭（#532，40b6c9e，未发版）**：审计参数副本在 Handle、人、平台三个通道都用 #526 的规则（字段名规则 + 值模式）；approve / reject reason、`chat.rename`、`connection.request_cancelled` 审计行里 `params` 以外的调用方字段同规则 |
| 182 | 镜像守卫的两处缺口：`uses: docker://…` 形式的 action 镜像不在扫描范围；runbook 里人工执行的命令（如 `host-gatekeepers.md` 的 `docker run … alpine sleep 1d`）不扫 | P2 | 下一波 | 开放（#531 审查记录） |
| 191 | 用户消息与自动标题原样存储（person 自己的文本，需要产品决定，#532 审查 E） | P2 | 待决定 | 开放（#532 记录） |
| 192 | Worker 报告（`tasks.result`、Facts、evidence）只做值模式、没有字段名规则；加上会改写 Fact 属性，需要语义决定（#532 审查 F） | P2 | 待决定 | 开放（#532 记录） |
| 193 | 门输出的 observation payload 与由它派生的 Fact 原样存储；改写属于语义决定（#532 审查 H2） | P2 | 待决定 | 开放（#532 记录） |
| 194 | 审计副本的字段名规则会遮掉治理上有意义的非密钥值：`create_connection.credentialKind`、`create_gate_instance.credentialMode` 的枚举值与 `passwordMinLength`（#532 审查 I）。二选一：列为例外（同 `maxTokens`），或放过 schema 声明的 enum 字面量 | P2 | 下一波 | 开放（#532 记录） |
| 201 | #530 主机核对（`release.md` §3.21 (a)–(c)）：下一次应用后确认 `provider-health.json` 已写出（属主 10001、0644、llm-proxy 启动日志无 `provider-health.json not writable`），失败的供应商在各选择处不可选，重测通过后无需重启即可选 | P2 | 下一次主机应用 | 待主机 |
| 224 | #538 的 P3 汇总：启用链接路径跳过定义变了的行（只在预览里提示）；observedFacts 能 upsert 出 Operation 类型的对象；对话工具行的门拒绝提示有误报；已有修订草稿时再次对齐的提示有误导；平台概览读取全部门实例 | P3 | 控制台整改 / 下一批 | 部分关闭（#667，2a978da：门拒绝提示误报、已有修订草稿时的提示关闭；启用链接跳过定义变了的行、observedFacts 能 upsert 出 Operation 类型的对象、平台概览读取全部门实例开放） |
| 225 | 审计员对 `get_action` / `list_principals` 的读权限：属治理变更，未决定，搁置待维护者定（#538 统筹补充） | P3 | 待维护者决定 | 开放（#538 记录） |
| 226 | Anthropic 从断点往回约 20 个块的回溯窗口：两次调用之间新增块超过这个数（如十几个并行工具调用）时会错过一次缓存；真实用量里看到再考虑在工具结果多时加一个中间断点（最多 4 个，pi-ai 已用 3 个）（#542 记录） | P3 | 下一批 | 开放（#542 记录） |
| 227 | worker 压缩后找不到启动消息时，Task 上下文退回追加到末尾，缓存又会失效；`get_task` 首次调用失败、第二次才注入时也会失效一次（#542 审查） | P3 | 下一批 | 开放（#542 记录） |
| 230 | 主机上有 44 个待激活用户，都是验收脚本建的测试账号；需要决定清理 / 归档方式，或让测试账号可区分（如固定前缀、单独工作区、验收后清理） | P3 | 下一批 | 开放（v0.46.0 上主机记录） |
| 231 | 主机操作被本地权限检查拦下时，执行会话必须停下等维护者在该会话里批准，不得自行重新发起（v0.46.0 窗口里 `--pull` 被拦后被重新发起）；下一个改 runbook 的 docs PR 在 `release.md` §3 窗口前说明里加一条：窗口前维护者在本地会话批准，或预先加允许规则 | P2 | 下一个改 runbook 的 docs PR | 开放（v0.46.0 上主机记录） |
| 239 | 门的幂等存储用默认权限，里面是原始 apply data 与失败信息；`host-env-init.sh` 只收紧了 `gate-host/`，其他门目录没收紧；scrub CLI 不碰门数据卷（扩大原 N8）；修复前写入幂等存储的 ssh 整行失败信息重试时会原样回放（#549 安全审查 C 项） | P3 | 下一批 | 开放（#549 审查记录） |
| 240 | 主机上 pi 会话转录是原文，entry 会话没有保留期限，并进每日备份（#549 安全审查 C 项） | P3 | 下一批 | 开放（#549 审查记录） |
| 242 | #541 体验验收 P3：① **最重要**：接入向导「在本工作区启用」这一步对非所有者只说「在本工作区启用是 owner 专属操作。」，用了英文 owner（全站叫「工作区所有者」），也没给出路（可加「申请连接」）；这一路径只做了代码核对、未实测；② 平台实例区对非平台管理员显示「去启用：X（只有平台管理员能打开）」，动作句却不可点，应改成「请平台管理员启用：X」；③ builder 的「审核 Operation 分类」里同一个 Operation 的多个版本各占一行（存量）；④ 失联 / 不可达的门同时写着「你的智能体已经可以直接调用」，自相矛盾（存量） | P3 | 控制台下一批（①先做） | 部分关闭（#554：①③ 关闭；② 是防御性修正（按现有代码走不到）；④ 接入向导一侧已修，就绪卡一侧见 253） |
| 245 | #541 记录的控制台 P2 / P3：审计 P1-15（刷新后回看工具调用）是否已由 #520 / #523 满足，核实后关闭；审计页动作筛选候选 `auditActionSuggestions()` 少 8 个工作区审计动作（`operation.description_updated`、`operation.governance_refreshed`、`draft.expired` 与 5 个迁移写入的一次性动作）；配额编辑抽屉同一错误显示两行、「必须是0 到 3」缺空格；同名 Worker 在「我的智能体」里无法区分；就绪卡可以写出所有者名字；对话审批卡缺策略行（`system.action_pending` 未带 `policyDecision`）；系统抽屉成员行用了「主体」一词；系统卡摘要「X 可直接调用」有歧义；Worker 弃用后详情面板显示「未找到」而不是「已弃用 v1」；一次发布触发两次 `execution_readiness` 与 `list_worker_definitions` | P2 | 控制台下一批 | 部分关闭（#554：P1-15 关闭、余项见 255；#559：同名 Worker 一类（我的智能体、当前生效、任务页、审计选择器）与「主体」关闭；#667，2a978da：审计动作筛选候选（工作区补 10 个、平台补 8 个，加覆盖测试）、配额抽屉文案、对话审批卡策略行、系统卡摘要关闭；#1403，2a54a5d：Worker 弃用后详情显示「未找到」与一次发布触发两次读取关闭；仍开放：就绪卡写出所有者名字（#1567，4d0c311：内核已带出 `owners`；控制台显示待做）） |
| 246 | 审查 #501 对 #541 的 P3：`platform.llm_provider_models_listed` / `_probed` 等不在注册表里的审计事件没有在 shared 声明种类，被当成改动显示在「最近平台改动」；模型管理令牌签发一次写两行审计；「最近平台改动」空态应说明只看最近 1000 条记录；成员被移出工作区时没有角色变化广播；`ModelsPage` 的 `isOwner` 应改为 `can('set_agent_policy')`；`get_workspace` 重复读取的开销 | P3 | 控制台下一批 | 部分关闭（#667，2a978da：空态说明、`isOwner` 改按权限判断关闭；未声明种类的审计事件、模型管理令牌两行审计、移出成员无角色广播、`get_workspace` 重复读取开放） |
| 248 | #549 列出的同类 P3：N9 门宿主 `/healthz` 返回原始目标错误；N10 `outbound-target` 对无法解析的 URL 回显原文；N11 `writeAudit` 没有中心兜底（每个调用方自己遮蔽）；人写文本原样进审计（`operation.description_updated`、`platform.workspace_purged` 的 reason） | P3 | 下一批 | 开放（#549 记录） |
| 249 | #549 审查 (3) 的次要项：`tasks` 的幂等键是未加盐的 sha256(input)（可对已知候选做离线比对）；`tasks.result` 只过值模式、不按秘密字段名遮蔽 | P3 | 下一批 | 开放（#549 审查记录） |
| 250 | 审查 #501 对 #549 增量审查的余量：图对象的 `identity` 不遮蔽（它是去重键）；Task input 是字符串时，`toSearchQuery` 的 200 字截断点落在带引号的值里，值的前缀仍可能进审计；llm-proxy 错误 message 里 24 个字符以上的模型名、路径会被打成 `***`，可把 `param`、`model` 加进保留键 | P3 | 下一批 | 开放（#549 审查记录） |
| 251 | #549 验收后续：申请表单的副标题仍写英文 owner（全站叫「工作区所有者」，与 242 ① 同类）；启用一个存量地址已带凭据的平台门实例只做了代码核对（应返回字段级说明、不建链接），v0.47.0 上主机后核对（`release.md` §3.26） | P3 | 控制台下一批；主机核对随 v0.47.0 | 开放（只剩主机核对 `release.md` §3.26；控制台半条在 main 上已不复现，2026-11-19 控制台负责人核对 packages/web 中文文案无 owner） |
| 258 | caddy 日志的查询串遮蔽只认 `键=值`：没有键名、只有值的查询串（`?<token>`）遮不到；目前没有调用方这样用（审查 #488 对 #556 的建议 b） | P3 | caddy，下一批 | 开放（#556 审查记录） |
| 298 | 中途更新里条目只有重复次数变了、内容没变时（两张完全相同的卡片），按行去重后会显示「(entries unchanged)」；不会让模型漏掉新内容（审查 #481 对 #582 的 nit） | P3 | 下一个改入口上下文的 PR | 开放（#582 审查记录） |
| 299 | `goal-orchestration-and-admin-agent-plan-2026-10-16.md` §3.4、§5.8 两处用「他」指代 owner，改为「owner」（#580 复审记录） | P3 | 下一个改该方案的 docs PR | 开放（#580 审查记录） |
| 304 | core 0025 之前的工作区 `ontology-guard` 仍是 `warn` 模式，是治理缺口；直接改成 enforce 可能打断老工作区的 agent，先在主机窗口统计 warn 命中量再决定（审查 #493 在 #593 的同类排查） | P2 | 主机窗口后（先统计再决定） | 开放（#593 审查记录） |
| 306 | AgentPolicy 的 `allowedSkills` / `allowedGatekeepers` 不校验引用：是上限，未知值只会让范围更窄（审查 #493 在 #593 的同类排查） | P3 | S11 L 车道 | 开放（#593 审查记录） |
| 307 | Skill 的 `applicable.gateKinds` / `objectTypes` 不校验：只是匹配提示，不涉及授权（审查 #493 在 #593 的同类排查） | P3 | S11 L 车道 | 开放（#593 审查记录） |
| 312 | 没有删除策略的能力：停用后的规则作为「需审批」规则留在策略表上（#592 作者记录） | P3 | S11 L 车道 | 开放（#592 审查记录） |
| 319 | 草稿与 Operation 共用命名空间：`report_task_result` 的 `operation_identity_conflict` 拒绝会让代表 member 的 Worker 知道「这个名字已被别人的草稿或已弃用身份占用」（一位信息；#593 之前同样的冲突以 409 让整次调用失败并带草稿状态，并非本 PR 引入）；另有两处导入草稿名的显示未转义（审查 #493 在 #593 第二轮记为 P3） | P3 | S11 L 车道 | 开放（#593 审查记录） |
| 321 | `find_*` 候选集仍包含已弃用版本，每个候选再查一次是否现行（`substrate/graph/meta-objects.ts:456` 一带），一次查询的扫描量随版本历史一直增长；#599 去掉了「最多扫 `limit` 行」的隐性上限后更明显。修法：把弃用过滤下推到 SQL，或给候选数设预算（审查 #493 在 #599 记为 P3） | P3 | S11 L 车道 | 开放（#599 审查记录） |
| 322 | `platform-handlers.ts` `queryRecentPlatformWrites` 只在最新 1000 条平台审计里挑写操作：只读轮询多时概览「最近平台审计」会显示为空。改成 WHERE 内过滤需要配索引，否则写操作稀少时退化成扫全表（#599 作者记录，审查 #493 同意登记） | P3 | S11 L 车道 | 开放（#599 记录） |
| 323 | Explorer 的 nodes / search / edges / temporal 先取 `EXPLORER_MAX_FETCH` = 5000 条再滤元本体类型，单工作区超过 5000 个对象或事实时结果与 `total` / `has_more` 只描述这一批（#599 作者记录，审查 #493 同意登记） | P3 | S11 L 车道 | 开放（#599 记录） |
| 332 | 成员自接入、停在 287 之前 gatekeeper-base 的门，其 `transport_error` 可能是发出后的网络失败，内核运行时按 `refused` 记；要区分需要门在答复里带协议版本，或在 `transport_error` 上标明是否已送达。平台自己开的门不受影响（#601 作者记录） | P3 | S11 L 车道 | 开放（#601 记录） |
| 342 | I-G1 / I-G2 定时检查每次全量扫描历史行（目前表很小）；表变大时加时间窗或按最近变化增量检查（审查 #493 在 #607 记为 P3，协调方同意推后） | P3 | S11 L 车道 | 开放（#607 审查记录） |
| 352 | Skill / Procedure 发布没有「现行版本由别人提议」的检查（Worker 已在 #614 处理）；控制台列表每个 id 只有一行，目前从线上触发不了必被拒的情况，只记录（#614 同类排查） | P3 | 控制台 | 开放（#614 记录） |
| 365 | 嵌套子 Task 结束后没花完的预算回到目标的空闲余量，不回到调用方：调用方之后再开子 Task 能用上，但它自己的预算不涨回去（#626 已知限制，审查 #493 delta P3） | P3 | S11 W1 | 开放（#626 审查记录） |
| 367 | 从调用方扣预算时，调用方在途那次模型调用的用量在扣完之后才记，调用方可能超出调整后的预算「一次在途调用」的量后被判 `budget_exhausted`；目标总量仍守住（审查 #493 delta 在 #626 记为 P3） | P3 | S11 W1 | 开放（#626 审查记录） |
| 373 | 传输种类没有对应接入包的 Gatekeeper 不会被 core 0045 回填，会留在平台视野外；迁移 NOTICE 打印数量，预期为 0，主机窗口按 `release.md` §3.34 预检核对 `will_skip`（#620 作者记录） | P3 | 主机窗口 | 开放（#620 记录） |
| 374 | S2 的验收工作区按设计保留，每跑一次 S2「集成 → 自己接入的门」里多 2 行 `accept_s2_*`：平台列表默认隐藏已停用工作区的行，或让清理覆盖验收工作区（审查 #488 在 #620 记为非阻塞） | P3 | S11 L 车道 | 开放（#620 审查记录） |
| 416 | 把「没有 await、没有 `.catch` 的 Promise」扫描做成 `pnpm ci:guards` 的一项（biome 1.9 没有这条规则；#680 用 TypeScript 类型检查手工扫过一遍，只有 I-G5 测试那一处） | P3 | 守卫 | 开放（#680 协调线程登记） |
| 419 | 已发版的能力包版本应不可变：`packs/<name>/<version>/` 一旦随发版进镜像，改文字也要出新版本；现在没有守卫挡住改旧版本（#679 改 ops-assets v1/v2 的 notes 因 #668 未发版没有代价，审查 #493 提出），建议在 `ci:guards` 比对最近的发版 tag | P3 | 守卫 | 开放（#679 审查 #493 记录）；2026-12-03 核查建议现在做，留在主线车道（`ai-native-architecture-review-2026-12-03.md`，#1682） |
| 432 | pi 配置目录的恢复钩子失败时只在 stderr 记一行，`/tmp/pi-agent` 保持原样直到容器重建 | P3 | 运行时 | 开放（#698 已知残留） |
| 433 | `KNOWN_PI_PATHS` 放行 gcloud ADC；智能体可往 `$HOME` 种 ADC 或 `~/.aws/credentials`，没有 `--model` 的启动路径或恢复会话时 pi 可能选到内置 provider、绕过 llm-proxy（推断）。建议 spawn 总带 `--model` 或用 `enabledModels` 限定，并改准测试注释 | P3 | 运行时 | 开放（#698 审查 #488 记录） |
| 446 | `ACTION_TYPE_FIELD_RULES.awaitDecision` 是 `ANY_CHANGE`，而 Operation 表按严格度判 `await_decision`：同一概念在两种类型上方向判定不同（两边都不算错，ActionType 这项改动总要确认）；要统一另开小 PR | P3 | S11 W3（P1） | 开放（#710 审查 #493 P3-2） |
| 447 | 通用 http 传输没有 multipart 绑定，RAGFlow 预设实例没有 `document.upload`，上传文件仍要用打包门 | P3 | S11 W3（P1） | 开放（#715 记录 1） |
| 448 | 打包门 `gatekeeper-ragflow` 的退役：需要主机窗口和仓库所有者决定；在那之前同一部署只能走一条路（看 `connectors` 里 `ragflow` 这一行，不看容器）；退役时只停容器不够，还要处理这一行接入包（`packaged = true`）和打包门的门实例，预设才能接手 | P3 | 主机窗口 / victor | 开放（#715 记录 2，#484 审查措辞） |
| 449 | KnowledgeBase / Document 两个对象类型挂在 ops-assets 下（历史债）；knowledge v1 先经 `requires.packs` 依赖 ops-assets v2，以后再迁出 | P3 | S11 W3（P1） | 开放（#715 记录 3） |
| 450 | 门宿主没有按实例的私有 CA：`GATE_TLS_CA_FILE` 是门宿主所有实例共用的唯一信任锚，自签证书的 RAGFlow 只能继续用打包门；要让预设实例接自签证书需要按实例的信任（不要给 `gate-host` 设这两个变量，会替换所有实例的信任） | P3 | S11 W3（P1） | 开放（#715 记录 4，#484 审查措辞） |
| 451 | 只回退代码期间若在旧版里删除了预设实例，它在门宿主数据目录下的加密凭证目录成为孤儿，两个版本都不清理孤儿目录 | P3 | 门宿主 | 开放（#715 审查 #488） |
| 452 | 能力包依赖只在安装入口检查：撤销被依赖包的改动段时回滚预览不提依赖它的包、回滚照样成功，依赖方的核验记录仍显示「已核验」直到下次核验；直接用 `publish_ontology_version` 改动被依赖的模块（变成「已定制」）、`enable_module` 升级同类；要提示或连带标记另开小 PR（计划 §3.4「回滚按反向依赖」的跨包部分） | P3 | S11 W3（P1） | 开放（#721 审查 #493 P3-1） |
| 457 | 已决定的门，Operation 描述的变化既不出现在待采用清单的变化里，也不会经 `refresh_operation_governance` 进入已部署副本（#710 起）；描述会注入 agent 的工具列表（`list_allowed_operations`），升级上来的工作区里 agent 和审批人看不到 #726 加上的删除提醒，只有新部署的副本才有（审批本身已强制） | P3 | 内核 | 开放（#726 审查 #493） |
| 458 | Worker 状态是 customized（内容对不上能力包的任何版本）时，`list_packs` 不给出它当前 `systems` 来自哪一版，控制台只能提示「已接的门不属于现在用到的系统」，说不出具体新增或去掉了哪个系统；要补齐需内核在组件状态上给出 head 的 `systems`（协调线程决定不单开 PR） | P3 | S11 W3（P1） | 开放（#724） |
| 459 | 验收脚本把 `MODELS_JSON_HOST_PATH` 指到别处的运行，worker-supervisor 不回报 `models.json` 摘要，没指定模型时这些运行没有环境指纹（只影响 accept 运行） | P3 | S11 W1a | 开放（#730） |
| 460 | 验收脚本 fake 模式每次按当前检出构建 fake-llm（#728），`deploy/fake-llm/server.mjs` 每变一次主机上就多留一个悬空的旧 fake-llm 镜像（只多一层 COPY）；要确认 `prune-images.sh` 是否清理它们，或在 runbook 写明由操作员清理 | P3 | 运维 / 验收 | 开放（#728 审查 #488） |
| 469 | 门确认对象不存在之后，图里原有「该对象存在」的事实没有取代或标为矛盾的机制，仍按当前事实被读到 | P3 | 内核（「门确认不存在」A/B 之后） | 开放（2026-10-24 协调线程登记） |
| 473 | 创建工作区时没有把入口模板摘要记进审计，已有工作区分不出「平台模板变了」和「这里改过」，提示只能两种情况都说（#747 起按模板生成的草稿会记摘要） | P3 | 内核 | 开放（#747 可选后续，合并线程登记） |
| 476 | docker 门自己的传输从不报告目标回答，在 docker 门上声明「表示不存在的回答」不会生效（声明照样进摘要） | P3 | 门 | 开放（#753 可选后续，合并线程登记） |
| 510 | 「存在」只按回答判断了最小一步（#799 方案 A，#501、#493 审查同意登记），剩下五处：没有 `result_mapping` 的 Operation 只看结果非空，门对「找不到」回 200 加非空错误体仍记 `seen_present`；cli / ssh 的 stdout 不解析，退出码 0 时打印 `[]` 也算看到；没匹配到也安静退出 0 的命令（如 `find`）按退出码算看到，这类 Operation 若被误声明了 absent 退出码，基线会记成 `seen_present`，且不在 B-a 发布确认的范围里；不要求匹配到的 identity 等于参数；规则只在内核里，数据库不判（I-AB1 仍只认 `seen_present`）。完整做法是给 Operation 加「存在」声明，可与按响应体判断不存在一起做 | P3 | 内核 | 开放（#799 记录） |
| 517 | 决策项：「真实 Task 回放生成用例」会和 holdout 拦截冲突。回放生成的 holdout 用例内容来自真实数据，同样的文字之后在真实结果里出现时会被拦；需要定口径，比如回放生成的用例只能进 dev，或对来源做区分（#813，协调线程要求登记；做回放生成之前必须先定） | P3 | 待决定 | 开放（#813 记录） |
| 518 | worker-supervisor 回滚到 #818 之前的版本时，旧 supervisor 的 reconcile 会把在跑的评测容器重新登记成不带 `denyAll`、也不带兜底放行名的条目，出网完全放开（#818 审查 #488 P2）。处理：发版手册 §3.73 与 §5 写明回滚 supervisor 前先终止带 `nexttime.egress-deny-all=true` 标签的 Task；这类容器从 E3-2a 起才有，E3-2a 首次设置 `egressDenyAll` 前核对手册说明仍适用 | P2 | W1a | 已接受（回滚旧 supervisor 的风险留在手册里处理）：已在手册处理（§3.73、§5）；E3-2a 前核对完成（#822：每个评测 Task 都带 `egressDenyAll: true`，手册无需改） |
| 519 | 容器启动到出网条目写入之间有几毫秒的窗口，期间可能套用同一 IP 上残留的旧条目；#818 之前对所有 Task 都存在（#818 审查 #488 P3） | P3 | worker-supervisor | 开放（#818 审查记录） |
| 521 | 自己接入、按成员连接账户的门，控制台里没有「录入我的凭证」（`issue_gate_credential_token` 只给托管实例），但这类门也会出「未连接此账户」提示，提示里的那一步做不到；作者认为与 520 要一起定门级入口，需要动内核的凭证签发能力（#821 UX P3） | P3 | 内核 + 控制台 | 开放（#821 UX 记录） |
| 523 | worker-runtime 镜像里 pi CLI 是 esbuild bundle，内联了 `undici` 8.10.2（4 条 high），pi 1.1.0 到 1.4.0 都钉死这个版本；#827 的 override 只改了 `/opt/pi/node_modules`，pi 实际执行的仍是 8.10.2，pi 进程的全局 fetch（含 extension 的请求）也走它。暴露面：extension 只经内部 HTTP 访问 kernel，出站只去内部 llm-proxy；结论的前提是镜像保留 `PI_OFFLINE=1`，少了它 pi 启动时会经 `HTTPS_PROXY` 用 TLS 访问 pi.dev，TLS 那两条通告就适用（#488 审查）。#827 正文说「bash 发请求走的不是 undici」不准确：bash 里跑 node 的 fetch 用 Node 自带的 undici，只是不是内联的那份（#488 P3）。修法：等 pi 上游发版不再钉 8.10.2，按 `pi-upgrade.md` §3 升级 pi 并删掉两处 override | P3 | worker-runtime | 开放（等 pi 上游） |
| 527 | #830 的两处前提没写在代码旁（#488 P3）：`release-please.yml` 的 publish-images 调用方保留 `security-events: write` 只为嵌套 scan job 的加载期权限校验，删了发版就起不来；`publish-images.yml` 的 scan 用 `github.event_name == 'workflow_dispatch'` 判断，前提是 release-please 只由 push 触发，以后给它加 dispatch 会重复扫描且让 publish-images 的结果重新受扫描影响（可改成 workflow_call 的布尔输入）。另：下一次发版 run 核对 scan-images 与 release-channel 确实并行 | P3 | CI | 开放（发版核对已完成：v0.51.0 发布 run 41117729638 里 scan-images 与 release-channel 并行；代码旁两处注释未补） |
| 529 | `release.md` §3.63 B 的只读 SQL 在 v0.46.0 上报错：`links` 表没有 `created_at` 列（v0.50.0 主机窗口记录）。修法：改成按该版本实有的列写，或注明适用的起始版本 | P3 | 手册 | 开放 |
| 530 | 主机不变式 I-S5-1 = 180，全在一个长期使用的工作区里，最晚一条 10-10 写入，v0.50.0 窗口里新增 0 条；是升级前的存量，需要决定是清理还是记为已知基线（v0.50.0 主机窗口记录） 。2026-11-27 更新：v0.70.1 升级前后都是 184（11-06 为 180），不是纯存量，仍在缓慢增长，与 968 同因；968 落地后再决定清理并把该工作区切到 `reject` | P3 | 内核 / 主机 | 开放 |
| 531 | 每次主机窗口的验收都会新建账号和工作区，持续累积；与遗留 230（测试账号清理）同源，230 仍开放（v0.50.0 主机窗口记录） | P3 | 验收脚本 | 开放（并入 230 一起定） |
| 532 | `release.md` §3.29 的迁移 NOTICE 计数与审计对不上：被暂停的「始终允许」规则在过期临时验收工作区里，清理排在迁移之后，规则与审计随工作区一起删除；手册应写明这种情况，或让核对 SQL 排除已清理的工作区（v0.50.0 主机窗口记录） | P3 | 手册 | 开放 |
| 533 | `report-usage` 按 Turn 统计时，api_observe 的第 10 次与 ssh Worker 的用量落在同一个 turn 上，无法单独拆分（v0.50.0 付费回归记录） | P3 | 验收脚本 | 开放 |
| 534 | 排队的评测试跑启动时遇到非配额的确定性错误会每个 tick 重试，挡住该工作区的派发；今天走不到。若 WorkerDefinition 版本将来可删，改为把这类试跑记 `errored(spawn_failed)`（#833 审查 #488 P3） | P3 | W1a | 开放 |
| 535 | worker-supervisor 不可达时，排队的评测试跑几个 tick 内全部以 `spawn_failed` 结束，评测判 `inconclusive`；实际出现再考虑退避（#833 审查 #488 P3） | P3 | W1a | 开放 |
| 536 | 非评测的 Worker 在它所代表的人被暂停后不会被终止：每次调用都被拒并写一行 `evaluation.seal_hold_refused` 审计，一直到它自己结束或跑到时长上限，期间仍花模型 token；只有评测试跑会被终止（#838 审查 #488 P3 与 PR「后续」第 3 条）。可改为暂停打开时终止该主体的在跑 Worker | P3 | W1a | 开放 |
| 537 | `eval_seal_hits` 只增不减、没有清理（触发器拒绝改删），现在量小；以后定审计保留期时把它一并纳入（#838 审查 #488 P3） | P3 | W1a | 开放 |
| 538 | 暂停打开时不通知任何人：只在审计、内核日志与「治理 → 评测」可见；操作员在控制台看不到自己名下的智能体已被暂停，只在被拒时见一次报错。实际出现 owner 漏看时，在状态栏或总览上提示（#838 PR「后续」第 1 条与 UX 观察） | P3 | 控制台 | 部分关闭（#1567，4d0c311：`execution_readiness.agentsPaused` 带出暂停状态；开放：控制台状态栏 / 总览提示） |
| 540 | Worker 在它引用的 Skill 之后才发布时，图上不画 Worker 到当时 Skill 版本的 `uses` 链接；目前没有代码读这条链接（#848 遗留 302 发布引用校验时 W1a 发现，协调线程要求登记） | P3 | W1a | 开放 |
| 546 | 验收 override 给 kernel 的挂载范围（只挂 `accept/models`、不挂含 `keys.json` 的整个 accept 目录）没有 validate-compose 守卫（#856 审查 #488 P3） | P3 | W1a | 开放 |
| 547 | 验收目录下 `provider-health.json` 写不进去（#856 之前就如此，只做记录；#856 审查 #488 P3） | P3 | W1a | 开放 |
| 552 | GO9a/GO9b 规划器分级与来历计数的存活变异（#493 P3-1：K6、K8、K9、K12、K14、K16、K18、K19、K22、K23 及 b0d010c9 一轮的 9 个），逐个补测试或说明为等价变异 | P3 | W1a | 开放 |
| 553 | `goal_planning_rounds` 的守卫可改为 deferred 约束触发器（#493 P3-3，可选） | P3 | W1a | 开放 |
| 554 | 没有测试覆盖「Worker 定义自带的 gate 让修订判为大修订」这条路径（#493 G3） | P3 | W1a | 开放 |
| 555 | 没有测试覆盖「人接受规划器提议后，来历计数归零」（#493 L3：把来历回溯改成不看轮次状态，现有测试照样通过） | P3 | W1a | 开放 |
| 556 | revision-class 与 enums 的注释写修订「从不扩大读取面」说过头：不带 gate 的新能力仍判为小修订；收窄注释，或另行决定是否改判 | P3 | W1a | 开放 |
| 557 | 回退到只含 GO9a 的构建时，它的控制台把 `applied` 的规划轮显示成未知状态（只影响中途回退，§3.87） | P3 | W1a / 控制台 | 开放 |
| 558 | pi CLI bundle 内联的 minimatch 仍是 10.2.6（GHSA-g3hv-75wg-m249，#869 只抬了 `node_modules` 与 pnpm 树）；#1692 起同样的还有内联的 ws（自动回 pong 不设上限）与 cross-spawn（只在 Windows 起批处理文件时可注入，镜像是 Linux）。等 pi 上游发版换掉（`pi-upgrade.md` §3） | P3 | pi 升级 | 开放 |
| 559 | pnpm 树里 `@smithy/core` 3.33.3 被上游标为 deprecated（logger 脱敏缺陷），下一个依赖波次评估（#869 #488 P3③） | P3 | 依赖波次 | 开放 |
| 561 | I-G6 无进展检查（GO10）与 GO10b 的过时判定都按审计 action 名 `goal_run.resume` 取时间，改名会让两处一起失效：把依赖写进审计词表的说明或加守卫（#872 #488 P3） | P3 | W1a | 开放 |
| 562 | GO12 推迟项 F2-B：层级目标（项目 ⊃ 容器，前缀冲突），等有真实需要再做（协调线程 11-01 06:42Z 定，`s11-w2/go12-default-plan.md` §8） | P3 | W1a | 开放 |
| 563 | GO12 推迟项 F3-B：排水内并发与每门上限（GO12 只解除阻塞，一次排水仍逐个 `apply`）（同上） | P3 | W1a | 开放 |
| 564 | GO12 推迟项 F5-B：修订草稿里编辑 Operation `target` 声明的入口（同上） | P3 | W1a / 控制台 | 开放 |
| 566 | docker `container.restart` 的目标身份按调用给的值逐字比较：名字、短 ID、完整 ID 被当成不同实例，同一容器可能并行排队（已写进 docker README 与 `add-gatekeeper.md` §6.1，#876 #488 P3①） | P3 | gatekeeper-docker | 开放 |
| 567 | 排水器遇到结果不明（indeterminate）的行记为存疑后继续往下排，门上同时在跑的 apply 可能超过两路；文档与注释的「同门最多 2 个」措辞需要改准（#876 #488 P3②） | P3 | W1a | 开放 |
| 568 | `accept_s2` 的 `container.restart` 场景加线上 `target` 的断言（#876 #488 P3③） | P3 | W1a | 开放 |
| 574 | GO14 推迟项 F5：Procedure 模板的步骤支持 `filesFrom`（读上游步骤留在 `/workspace/out` 的文件）；`ProcedureEditor` 与 `from-procedure.ts` 要另做，另走一轮 UX（协调线程定，`s11-w2/go14-default-plan.md` §8） | P3 | W1a / 控制台 | 开放 |
| 575 | GO14 推迟项 F3-B：保留租约只刷新当前计划里被某个 `filesFrom` 点名的步骤目录以省盘（GO14 先刷新未结束目标里所有已成功步骤的目录）；代价是修订后新加的引用可能指向已过期的目录，等主机上真遇到占盘问题再评（同上） | P3 | W1a | 开放 |
| 576 | GO14 暂停原因只写在审计里：目标视图应带结构化的暂停原因（读文件的步骤、上游步骤、状态 `missing` / `not_owned` / `not_a_directory`），控制台按它点名是哪一个上游，步骤卡片也标出来；要改内核与 wire（#884 UX P3-1） | P3 | W1a / 控制台 | 开放 |
| 577 | `accept_s2` S14 没覆盖 spawn 时的 409 `upstream_unavailable` 路径，目前只有 supervisor 单测覆盖（#884 #488 P3③） | P3 | W1a | 开放 |
| 590 | 管理员起名的 gate id 与连接器名不允许点号，带域名的主机名进不来，但单段名（如 `db01`）可能就是主机别名，会原样进入管理员智能体的上下文；AA4 定可读名字时再处理（#900 #488 P3） | P3 | W1a（AA4） | 开放 |
| 593 | llm-proxy 每次预算 402 都往 `llm_usage` 写一行 refused（内核有压力时最多多等 5 秒）；客户端拿到 402 后若一直重试，这些行会不断增加。写入量目前受人的操作与 Worker 启动次数限制；真要限制，做法是在 llm-proxy 里按会话合并或限速，另开改动；`operations.md` 写看量的方法（#910 #488 P3） | P3 | W1a（llm-proxy） | 开放 |
| 608 | 绕过内核直接写库时，0035 的触发器在行锁之后才拿提案依赖锁；和内核路径（先拿依赖锁再拿行锁）顺序相反，可能死锁，Postgres 中止其中一个，两边都不落库。0035 文件头已写明，不计划修（#923 自述） | P3 | 内核 | 开放 |
| 617 | 平台 → 管理员智能体页只显示容器状态和最近的 Turn，不显示这个会话花了多少 token；要加一个按 `sessionId` 汇总 llm 用量的读（AA4c 方案 F10.9） | P3 | W1a（AA4c 之后） | 开放 |
| 618 | 平台运行状态与滚动升级只看入口容器（`entryResidentsOnly`），管理员容器在平台运行状态里看不到；要给管理员容器一块只读的显示（名字、状态、最近活动），停它仍走 `stop_admin_agent`（AA4c 方案 D8） | P3 | W1a（AA4c 之后） | 开放 |
| 625 | 工作区切换器上没有管理员提案角标：所有者只在当前工作区看到侧栏「能力目录」角标，切换器里看不出别的工作区有提案在等他。要一项按调用者所拥有工作区汇总的跨工作区计数能力，由内核算，控制台不逐个工作区请求（#947 UX P3-2） | P3 | 控制台 + 内核 / W1a | 开放 |
| 626 | accept_s2 的管理员智能体场景只核对工具列表（`ADMIN_TOOLS=ok`），没有核对模型在管理员容器里看到的系统提示词确实是 `ontology/admin-agent.yaml`；让 fake-llm 再报告 `ADMIN_PROMPT=ok`（#949 #481 可选建议 2，协调定） | P3 | W1a | 开放 |
| 627 | 「管理员智能体」页不列出正被熔断关着的目标：#956 只在审计行上说明为什么被拒、何时恢复，平台管理员要知道哪些目标关着只能去查审计；在目标行上写出「熔断中，暂停到 …」（#956 UX 验收同一条合并；协调 11-05 定先不做，AA5 回顾时再定） | P3 | W1a | 开放 |
| 629 | accept_s2 工单旅程收尾只把平台部分回滚成 gate-host 实例停用、删不掉：开着管理员智能体的主机（新装默认开）每跑一次 S2，「平台 · 集成」页多一个停用的 `accept-tickets-<nonce>` 实例，gate-host 加密存储里也留一份测试凭证。`delete_gate_instance` 在有 `workspace_gate_links` 行时一律 409 `gate_in_use`，内核没有删这张表的路径（core 0042 收回了 DELETE），gate-host 只在实例从列表里消失时才清凭证；要修得先在内核加一条路（所有者解除已停用的关联，或回滚平台部分时连同只剩停用关联的实例一起删），属设计改动，AA5 回顾再定（#959 #488 P3）。v0.63.0 主机窗口打开开关后跑 S2，留下两个停用实例、两份测试凭证和一个 connector，未清理。2026-11-27 更新：v0.70.1 主机窗口后停用实例已到 5 个，其中 3 个仍被工作区关联；每次主机验收都在增加，建议在下次主机升级前做内核的解除关联路径 | P3 | W1a | 开放 |
| 631 | 管理员提案的验证没查连接器禁用列表：Operation 被禁用时验证照样 `verified`；`needs_platform` 的系统也不列出被切断的那个门，提示沿用能力包那一句，Worker 沿用的自接门被暂停时这句不准（#966 #501 P3-2） | P3 | W1a | 开放 |
| 632 | Gatekeeper 对象缺连接配置的老实例（P-B2a 之前、门宿主宣布之前就启用的）被 `readConnectorStandings` 算作已接上：会成为绑门候选，能力包 requirements 也算接上；可运行时按没启用拒绝（`gate_not_enabled` / `GatekeeperNotFoundError`），验证也记 `needs_platform`。要在 `gateConnectedByPlatform` 的调用方统一成一个意思（排除，或标成需要重新启用并给所有者修复路径）；安装记录里这种门仍显示成 id（`family-item.ts` 仍走 `getGatekeeper`）。只有老数据会碰到（#968 #501 P3-3 后半） | P3 | W1a | 开放 |
| 635 | 已删除、或还没宣告的门在验证和绑门阻断里都被说成「需要平台」（`needs_platform`），标签不准，结论本身没错（#966、#968 上 #493 的可选观察 1 合并） | P3 | W1a | 开放 |
| 638 | 「平台 · 模块」的「本部署附加的能力包」卡片里，没读进来的目录的原因在中文界面里是内核的英文原话；常见几种（同名、撞组成部分、缺依赖、循环）应有中文说法。干净的做法是 `extra_packs_status.skipped[]` 加原因代码（线上契约变更），控制台按代码翻译、原话作补充（#977 UX P3-2） | P3 | 控制台 + 内核 / W1a | 开放 |
| 639 | `operations.md` 两条示例命令读错了层：`cap runtime_inventory \| jq '{activeImage, …}'` 与 `cap platform_status \| jq '{health, …}'` 没有先取 `.result`，而 `cap` 返回 `{ok, result}`，照抄只会打出一串 null；应改为 `jq '.result \| {…}'`（#979 上 #488 发现，非本 PR 引入） | P3 | W1a | 开放 |
| 642 | WorkerDefinition 的 `gates` 语义漂移：`worker-definition.ts` 把 `gates` 当作定义 can_act_on 的门；`handle-mint.ts` 的 `delegatedRequestAction` 让持有门资源的 Handle 把请求权下放给子 Handle，但 Handle 自己能否调 `request_action` 看能力名单。结果只声明 `gates`、不声明 `request_action` 的 Worker 自己对这些门请求不了，持有 `invoke_worker` 时却能把请求权转交给子 Worker；同一字段在入口 Handle 上是「只能转交」，在 Worker 上本该是「自己做」。协调已定默认值不改（执行权必须显式声明，审批人在草稿里看得到 `request_action`），字段语义怎么收拢留给本条（staging `--real` 第二轮 run 42182615259、#986 §2.2） | P3 | 内核 | 开放（阶段内处理：默认能力一半已由 #1729 ac594e5 关闭（外部审查 X2，12-05 曾升 P2）；余项是门 `resources.gatekeeper` 只在子 Handle 有执行类能力时才写入，按 R-35 收拢（`entryScope` 已如此），剩显式声明 `invoke_worker` 而无执行类能力的定义仍能把请求权交给子 Worker） |
| 644 | 主机上 `cli.raw_secrets_scrubbed` 审计记为 unattributed：主机没设 `NEXTTIME_PLATFORM_ADMINS`，`apply-release.sh` 也没传 `--actor`。要定是 apply 默认带上执行人，还是 runbook 要求设平台管理员（v0.63.0 主机窗口） | P3 | 运维脚本 / 手册 | 开放 |
| 651 | 主机上一段时间内有几个内网地址每隔几秒就以 `Host: kernel:8080` 连一次 `/ws`，来源容器未确认；要查清是哪个服务、是否该连、连不上时有没有退避（v0.63.0 主机观察，#1003 线程） | P3 | 运维 / 内核 | 开放 |
| 653 | capability-matrix 守卫的已知局限（#1006 上 #488 的 P3）：interactive 模式（`INTERACTIVE_TOOL_CAPABILITY_NAMES`）与 Worker 工具没进 M3；M2 把注释掉的调用也算进去，泛型里带括号时会误判成 indirect；M5 只检查内核测试里有没有出现这个名字；~~棘轮只要求等于计数，没有和 base 比较「只降不升」~~（#1013 已修）；工具列表靠解析源码读取（读不懂会报错，entry 与 admin 同一解析器），没有导入构建产物 | P3 | 测试守门人 | 开放 |
| 657 | 控制台写入口还没有 e2e 走到（缺口 G5 存量）：capability matrix 里非 observe、有控制台入口的写 capability 122 行，87 行标 `waived: 657`（`ratchet.e2e_waived` 初始 87，只降不升）；先补 UX 指定的五个所有者关键动作 `confirm_goal`、`release_goal_hold`、`revise_goal`、`publish_operation`、`refresh_operation_governance`（之前只被伪造回答走到过，批次 E 第一项），其余由批次 C、E 与后续旅程逐步消减（#1018）。**进度**：#1043 首批 6 行改为 observed（上述五个加 `pause_goal`），`e2e_waived` 87 → 81；#1046 给 CI 栈加了自接入的门 `ci-self-gate`，连接与门清单 5 行（`create_connection`、`rotate_connection_secret`、`suspend_self_connection`、`resume_self_connection`、`confirm_gate_manifest`）改为 observed，`e2e_waived` 81 → 76；#1068 旅程 ⑮ 走完一个目录条目的生命周期，8 行改为 observed，`e2e_waived` 76 → 68；#1074 旅程 ⑰ 在控制台里提议、放弃和弃用 Operation，3 行改为 observed，`e2e_waived` 68 → 65；#1076 旅程 ⑱ 走完一个用户的成员资格和一个服务凭证的一生，6 行（`add_membership`、`set_membership_role`、`remove_membership`、`set_principal_role`、`rotate_api_key`、`disable_principal`）改为 observed，`e2e_waived` 65 → 59 | P2 | 测试守门人（已排期） | 开放 |
| 661 | 批次 D 遍历测试的后续（#1025 上 #493 的不阻塞建议，详见 `docs/test-coverage-gaps-2026-11-06.md` §5.7）：存在性旁路对照（拒绝与不存在是否可区分）、Handle channel 也走一遍、更多种子数据、`security definer` 函数的静态检查；#1027 上 #493 又补两条，等内核改动落地后做：Handle 被拒写 refused 审计落地后加一个必然被拒的正向对照，`acting_through` 落地后补一两个 Handle 代人写的调用、核对领域行的 actor | P3 | 测试守门人 | 开放 |
| 668 | #1029 上 UX 提到的已有问题，留给前端总审：流程编辑器的英文标签是原始字段名；窄屏下目录抽屉没有关闭按钮；直接打开新建 Skill 的地址会显示「未找到」；英文界面的相对时间仍是中文（「4 分钟前」，#1035 UX 验收时发现）；打开的聊天页有两个 h1，分别是列表栏的「对话」和聊天标题（#1040 #501 审查时发现）；「发布这个 Operation」确认框里没变的分类字段也画成「旧 → 新」（如「执行 → 执行」），没变的应只显示一个标记并写「不变」（#1043 UX 验收时发现）；系统与授权页的「直接注册门（旧路径）」宜改名「直接注册门（不经申请）」，并说明它与「申请连接 → 完成」结果相同、只是不留申请记录（#1046 UX 验收时发现）；能力包撤销预览里权限边界勾选框的文案没说方向，宜写「撤销后 Skill 正文回到 v1」；导出的下载文件名是 `<name>-<version>.tar`，`operations.md` §14.10 的示例写的是 `<name>.tar`，二选一改一致（#1052 UX 验收时发现）；对话页「结果不确定」的提示用的是红色错误样式，宜改成琥珀色警告样式（#1053 UX 验收时发现）；Skill 编辑器恢复草稿后，在同一次打开里把正文改回原文，恢复提示仍写「还没有保存」，要到下次打开才消失（#1062 UX 验收时发现）；Worker「使用情况」里组合列表的「原样」固定排第一；被输出约定拒绝的失败类别写成「交回的结果被拒」（与 Skill 使用情况共用），不要写成自相矛盾的「没有交回结果 · 结果不符合目标步骤的输出约定」；「平台原因」的文案补上模型调用被平台拒绝（预算或密钥）；版本行「建议复核」默认展开触发它的那一组（#1064 UX 验收时发现）；目录列表没有「显示已弃用」筛选，所以全部版本都弃用了的 Worker，它的「使用情况」在控制台里到不了（#1068 UX 验收时发现）；Operation 弃用后仍在目录里列出并标「已弃用」，Skill、流程、Worker 弃用后则从目录里消失，两类表现不一致，宜统一为都显示，再加「显示已弃用」筛选（#1074 UX 验收时发现）；成员资格的标签写「已停用」，对应的动作却叫「移出」，宜统一为「已移出」（#1076 UX 验收时发现）；目标详情里规划 Task 的链接在中文界面显示英文「Goal planner」（#1111 UX 复看时发现）；接入表单收到 400 后焦点留在 body、不移到出错的字段，390 宽度下清单来源的说明贴着底部按钮栏（#1129 UX 复验时发现，原有行为）；批准前审批页看不出门的地址已经不能调用（如 https 规则拒绝），批准人会批准一个注定失败的动作，宜在审批页显示门的地址状态（复用门卡片的「需要重新接入」）（#1131 UX 验收时发现）；本体端点拒绝的措辞（#1141 UX 复看）：装包预览句序是「问题：明细。怎么办。所以现在装不上…」，「所以」接在怎么办后面因果断了，只给一个办法时不该说「都」，英文出现两个冒号；撤销预览仍先说通用的「要么…要么…」再列明细，宜像装包预览一样按明细只说对应那一句；本体族与依赖包（#1154 UX 验收）：L1 拒绝时若真正原因是依赖包的已装版本去掉了这个类型，文案只建议依赖另一个恰好声明了它的包，没提版本不兼容（需 details 带上依赖包和版本后改说法）；「额外能力包」的 warning 条目是内核英文原句，中文界面也显示英文，和同区块的 `skipped.reason` 一样（需把 warnings 结构化后中文化）；自接门换地址（#1156 UX 验收）：`gate_address_change_blocked` 的下一步写「等它们结束（或处理掉）」，可批准者是平台管理员，看不到也处理不了这些请求，应改为指向工作区所有者；PR-b 的控制台入口要让工作区所有者看到「已换址」和「到旧主机清除账号凭证」这一步（目前只记在平台审计里）；换地址结局（#1168 的 #501 与 UX 可选项）：平台驳回提示可补一句原因也会在「更换地址」里给所有者看到；「更换地址」抽屉里被驳回的提示宜改成「要换就在下面重新申请」；结局提示宜在一段时间后或门在现地址已健康时收成一行；门没有成员账号时，已批准提示不必提账号凭证；#1191 UX：已结束换地址申请的历史每行 5 行高（390 宽下一页约 3900px），可把地址合成一行、结局补充和申请人合成一行；折叠头可带上最近一条的结局和时间 | P3 | 控制台（前端总审） | 部分关闭（#1411，647dfa9：「英文界面的相对时间仍是中文」一条关闭；其余仍开放）；#1527（3083ea0）关闭第一批 9 条：直接打开新建草稿地址显示「未找到」、聊天页两个 h1、发布 Operation 确认框没变的分类字段画成「旧 → 新」、「直接注册门（旧路径）」改名并说明、「结果不确定」改琥珀色、恢复草稿改回原文仍提示「还没有保存」、成员资格「已停用」改「已移出」、`gate_address_change_blocked` 下一步指向工作区所有者、规划 Task 链接显示英文；#1530（f083ca0）关闭第二批 7 条：流程编辑器英文标签是原始字段名（已由 #1220 修）、窄屏目录抽屉没有关闭按钮（已由 #1385 修）、能力包撤销预览权限边界勾选框没说方向、导出文件名与 `operations.md` §14.10 不一致（改文档）、Worker「使用情况」组合列表「原样」排第一、被输出约定拒绝写「交回的结果被拒」、「平台原因」补上模型调用被拒和「建议复核」默认展开触发它的一组；#1542（16ac196）关闭第三批：自接门换地址结局在门已正常或超过一周后收成一行（#1156）、驳回后「更换地址」写「要换就在下面重新申请」、驳回提示补原因、「门没有成员账号时已批准提示不必提账号凭证」按关闭处理（原句本是条件句，平台不知道自接门主机上有没有成员账号，UX 与协调同意）（#1168）、平台「已结束的换地址申请」行变矮、折叠头写最近一条结局（#1191）、本体关系类型拒绝的句序与「做不到时 / 都做不到时」、撤销预览只说对应那段（#1141）、注册门出错后焦点到出错字段、390 宽报错不被底栏挡（#1129）；仍开放：「显示已弃用」筛选与统一、依赖包 L1 措辞、额外能力包 warning 中文化（要内核先给结构化 details）、审批页显示门地址状态） |
| 676 | CI 的切工作区脚本在 `create-workspace` 成功、却解析不出所有者 key 时，Playwright 重试会撞上同名工作区 `ci-e2e-switch`（#1048 #488 审查 P3，43e288e0 起就有） | P3 | 测试守门人 | 开放 |
| 678 | e2e 定位守卫的 L3（#1056）还有几种写法管不到：把函数以标识符传进 `evaluate`、方括号调用（`el['click']()`）、复合赋值、`addInitScript`；现有代码都没用到（#488 审 #1056 时提出） | P3 | 测试守门人 | 开放 |
| 694 | web-e2e 的墙钟时间（接遗留 684）。#1115 把整套上限调到 17 分钟，当时整套用 679 秒，占 67%。`scripts/e2e-budget.sh` 在超过上限的 70% 时给 PR 留 warning 注解；**第一次出现这条 warning 时**就动手：把整套拆成两条并行 job（各起一套栈，合并 M4 记录器的输出，先排查跨文件的状态依赖），或给最慢的两个 resilience 用例瘦身（kernel-restart 67 秒、network-and-switch 57 秒）。另有 #488 的一条 P3 顺手带上：e2e.yml 里调用 `e2e-budget.sh` 后加 `\|\| warning`，免得这个只做报告的脚本出错时改变 step 结论 | P3 | 测试守门人 / #488 | 开放 |
| 703 | worker-runtime 镜像里的 fd 是手动钉的版本（v10.5.2，官方静态构建，两个架构的 SHA-256 钉在 `deploy/worker-runtime/Dockerfile`），没有 bot 盯。每个依赖波次核对 fd 的新版本与安全公告，升级时同时改版本和两个摘要（`pi-upgrade.md` 2.2）。常驻核对项，#1137 合入时登记 | P3 | 依赖波次 | 开放（每波次核对） |
| 709 | 编号作废。#501 审 701 设计时一度推断 `create_connection` / `rotate_connection_secret` 不检查 salt 是否与其他门重复，读代码后不成立：`create_connection` 已查（冲突回 409），`rotate_connection_secret` 的 salt 由内核自己铸造。真正没挡住的两点见 711 | — | — | 已撤销（推断不成立） |
| 710 | 依赖运维配置。`resolveGateTarget` 每次调用都按主机（内核视角的主机名加端口）判断要不要发平台 `gate_token`，平台宣告或创建实例时不检查这个主机是否已被某扇自接门占用。标准部署下没有工作区角色能触发：`gate_instances.endpoint` 只有持平台凭证的宣告方写，默认宣告地址是 compose 裸名，而自接门不允许裸名。只有两种运维配置会触发：把某个打包门或 gate-host 的服务名放进 `NEXTTIME_CONNECTION_ALLOW_HOSTS`，且工作区在它首次宣告前就自接了它；或把 `GATE_PUBLIC_ENDPOINT` 改成某个工作区早已自接的地址。后果是工作区经自接门带着 `gate_token` 调到平台门，绕过实例的启用和链接决定（disabled 也匹配）。反方向（先有实例再自接）已被拒绝。加固候选：宣告或创建时撞上已有自接地址就拒绝或停在 discovered 并告警；或 `resolveGateTarget` 只给经平台链接登记的 Gatekeeper 发平台凭证。#501 审 701 设计时提出，内核作者核实可达性后定为 P3，不并入 701 | P3 | 内核 | 开放 |
| 722 | `/ws` 每次调用的复查（`recheckHumanSession`）对 API key 主体只看「还有没有 key」，Handle 签发（#1180）比对的是「是不是这次出示的那把」，同一条连接上两处口径不一致。行为上安全：服务主体自轮换 key 后，旧连接申请 Handle 会被拒（`credential_revoked`），用新 key 重连即可。对齐会让自轮换的连接在下一次调用时被关掉，改变 R-06（D-05）的语义，需单独决定。#501 审 #1180 时提出，协调定为注释加遗留 | P3 | 内核 | 开放 |
| 737 | 旅程 ⑱（`18-members-lifecycle.spec.ts`）用 `rotated.locator('.mono')` 按 CSS class 取轮换后 key 的文本，改样式就会断，B1 的定位器守卫也可能把它算进基线；宜给 key 的元素一个 test id，或改用按角色的写法。测试守门人审 #1076 时提出（可选；同时提的 `page.request` 带 cookie 一条，审查人认为不用改） | P3 | 测试守门人 | 开放 |
| 752 | 设计项：要不要像 Skill / 流程（#764）那样，让内核允许在所有版本都已弃用的 Operation 名字上开新版本。现在这种名字的提议回 409、导入跳过、门侧刷新也不开新版本（#501 在 #1231 实测），控制台按此写了说明。遗留 749 的两条路之一，#1231 选了只改文案 | P3 | 内核 | 开放 |
| 756 | 平台审计页 `create_gate_instance` 行下方「参数里隐藏了 1 处疑似凭据」藏的只是凭据模式值，顶层又明文显示同一个值，容易让人疑惑。要消除得让参数副本也放过这两个值，需要在共享的字段名规则或审计副本里加例外，#1243 有意没碰，需单独决定。UX 复核 #1243 时提出（可选，不是 #1243 引入的） | P3 | 内核 / 控制台 | 开放 |
| 758 | `record_decision` / `record_procedure_followed` 仍按调用者找正在跑的轮次：成员客户端的 Handle 发来的调用会挂到这个人入口 agent 正在跑的那一轮上。改成只认 entry 会话会让这类调用从成功变成 409，需单独决定。另外两者对管理员 agent 的会话不传 `adminSessionId`，可能挂到同一个人正在跑的入口轮次上（#493 推断，未测试，与 AA4c 给 `invoke_worker` 修过的同类）。#1245 有意不改 | P3 | 内核 | 开放 |
| 790 | 出口代理对没有允许列表的来源：公网 IPv4 字面量放行，公网 IPv6 字面量按 `bare-hostname` 拒绝（IPv6 没有点被当成裸主机名）。方向 fail-closed，按「隔离只增不减」不改；要放行公网 IPv6 字面量需要单独决定。标签本身可以加一个新原因值照样拒绝、不必放宽，只是要加一个 `PolicyDenyReason` 值，指标 `nexttime_egress_requests_total` 与内核记录的 egress 条目多一个 `reason` 取值，成本不相称（控制台不显示出口代理的拒绝原因，#493 在 #1332 更正），所以留着（#1328 边界，#493 纠正）。另：`policy.ts` 第 3 步注释已补「不放宽也能改标签」（5dd7a4d，#1332）；zone 条目 `[fe80::1%eth0]` 按 `fe80::1` 匹配，原有行为，仅记录 | P3 | 出口代理 | 开放（待单独决定） |
| 804 | OpenAPI 导入时，无参数、无请求体的 Operation 的 `params_schema` 是 `{}`，收任意参数，GET 会把它们原样放进 query；只有 `additionalProperties` 的映射请求体丢掉值约束（原有缺口，#1368 的 #501 审查指出）。顺带补 #1368 审查指出的用例缺口：`type` 列表不含 `object`（如 `['array','null']`，"列表一律当能收对象"的变异存活，#493 可选项）、媒体类型大小写与空白（#501 可选项）。需要单独决定：修了会让所有无参数 Operation 的定义变化（升级后都要审阅、采用、对齐） | P3 | 内核 | 开放 |
| 808 | 门读目标系统的响应没有字节上限（`HttpTransport`、MCP `tools/call`），大响应会整体读进内存；`result_mapping` 可能把大响应裁小，所以上限值要单独决定（原有缺口，#1374 的 #501 审查指出；`tools/list` 的上限随 #1374 修）。`application/goal/platform-observation.ts` 的 `recordPlatformObservation` 也会整份遮蔽门结果，它的判断谓词要读完整的值、不能简单截断，根本修法同样是给门读响应加字节上限（#1396 的 #501 审查补充）。不挡发版 | P3 | 门 / 内核 | 开放 |
| 809 | 发布前留给人的凭据草稿有多个时，菜单打开的是整个 Operation 列表，这几个草稿混在全部条目里；等目录支持按门或草稿筛选时带上筛选条件（#1377 的 UX 复验小意见，依赖目录筛选能力） | P3 | 控制台 | 开放 |
| 818 | `secretFieldLiterals` 按节点数（对象 / 数组）限界，不数条目：参数有 100 万个键时耗时约 1.6 秒，每次工具调用结束走两遍（实时 `redactToolResult` 与 `buildToolCallRecord`）。为了遗留 185，字面量必须收全，不能简单截断，修法要先做决定（#1396 审查中 #501 提出，不属于该 PR） | P3 | 内核 | 开放 |
| 821 | llm-proxy 客户端投递缺用例：客户端先落后、停滞表起跑后又自行离开时，表到点不应回调 `onCutOff`；`cutOff` 里的 `gone()` 守卫现在删掉测试也不变红，后果只是多一行误导性的切断 warn，不影响记账（#1401 的 #493 审查可选意见） | P3 | llm-proxy 测试 | 开放（挂起：测试缺口，只影响一行日志，不影响记账与客户端） |
| 822 | 控制台开发构建下读取偏多：进「目录 → Workers」时 `list_worker_definitions` 读 4 次，发布后 `get_workspace` 等读两次以上；可能是 React StrictMode 的双挂载，生产构建是否同样多读未核实（#1403 的 UX 复验观察） | P3 | 控制台 | 开放（挂起：只在开发构建观察到，可能是 StrictMode，生产构建未核实影响） |
| 823 | llm-proxy `tested-keys.json` 缺用例：schema 允许 `{key: null, testedAt: "<时间>"}` 这种 `track` 不会写出的组合（手改或损坏的文件），`match` 里的 `entry.key === null` 判断挡住它、使 `resolve()` 不抛错；删掉这个判断测试仍全绿（#1405 的 #493 复审可选意见，#501 复审同一条） | P3 | llm-proxy 测试 | 开放（挂起：测试缺口，现有代码正确，只在手改或损坏的文件下才会走到） |
| 824 | 提示气泡下的「F8 聚焦到提示」/「Esc 返回」一行在触屏手机上也显示，但手机没有 F 键，用不上；可用 `@media (hover: none)` 隐藏（#1407 的 UX 复验可选意见） | P3 | 控制台 | 开放（挂起：只是一行用不上的提示，不影响触屏操作） |
| 826 | CI 只在 Node 22（undici 6）上跑 llm-proxy 测试，覆盖不到镜像 Node 24（undici ≥ 7.11）上「fetch 已解压 zstd、proxy 去掉压缩头与长度」这条路径；不变式测试已写好，CI 的 test 加一个 Node 24 的 llm-proxy 任务（或用镜像跑一次 smoke）即可覆盖（#1413 的 #493 复审可选意见） | P3 | CI | 开放（挂起：测试缺口，等 CI 加 Node 24 时一并做） |
| 830 | 用量暂留期限的用例取 25 小时与 23 小时，夹在 1 小时余量两边，把期限从 24 小时放宽到 25 小时的变异不会被抓到；改成 24 小时加减 1 分钟即可把期限值锁住（#1427 的 #493 复审可选意见） | P3 | 内核 | 开放（挂起：测试缺口，行为已由审查实测） |
| 831 | 「我的智能体」页门健康读失败时，列表各系统的「检查中」整排撤掉、行高收回，390 宽度下用户已滚到列表时 CLS 约 0.22–0.23；建议失败时把占位换成中性的「未知」/「Unknown」而不是删掉（#1429 UX 复验 P3-4） | P3 | 控制台 | 开放（挂起：外观细节，下次动这页时顺带修） |
| 832 | 「我的智能体」页 zh 390 宽度下，说明句带「正在检查各系统的连接状态…」时占两行，探测回来后缩成一行，列表整体上移约 19px；各行已有「检查中」，这句可以去掉（#1429 UX 复验 P3-5） | P3 | 控制台 | 开放（挂起：外观细节，下次动这页时顺带修） |
| 833 | 「我的智能体」页 en 390 宽度下，右栏「当前生效」的「Read only」+ 健康标签在换成「Unreachable」「Credentials rejected」后折到下一行，右栏从约 1330px 长到约 1720px；右栏排在表单与保存按钮之后，不推动可点控件（#1429 UX 复验 P3-6） | P3 | 控制台 | 开放（挂起：外观细节，下次动这页时顺带修） |
| 835 | `adapters/gatekeeper-client` 的门错误消息先遮蔽 64 KiB 窗口再截到 4 KiB：窗口内的替换让文本缩短 60 KiB 以上、且窗口正好截在一个秘密中间时，末尾会留下这个秘密的开头；正常的门给不出这样的错误消息，恶意的门能回显的凭据它本来就有；修法是套用 819 的截断规则（#1433 的 #493 审查建议登记，#501 认为不必） | P3 | 内核 | 开放（挂起：需要窗口内替换掉约 60 KiB 才会触发，现实中到不了） |
| 836 | Operation 修订草稿的已发布行不在列表里（分页或未列出）时，说明没有比较，差异区却写「治理字段和执行定义都和已发布版本相同。」：只改说明的草稿看起来像没变，混合改动少掉「说明变了」；建议补半句「说明没有比较」/「the description was not compared」（#1432 UX 验收 P3-1） | P3 | 控制台 | 开放（挂起：空状态措辞，下次动这页时修） |
| 838 | 目标规划预览的 4000 上限（`PLANNER_OUTPUT_PREVIEW_CHARS`）与 `stepOutputPreview` 委托没有用例钉住：上限改成 ×2 的变异在真实 Postgres 上跑 goal 全目录也抓不到；补一条在该常量处截断的用例即可（#1436 的 #493 复看可选意见，#501 指的是同一处） | P3 | 内核 | 开放（挂起：测试缺口，行为已对） |
| 839 | `gatePayloadKeptRaw` 的注释只举了 `"credentials":{` 一种上界：秘密字段下的 `null`、`""`、`true` / `false`、`[]` 在切成文本的旧行里也会被值模式计入（整段存时不会）；修法是注释写明，或在文本路径上排除这几种字面量（#1442 的 #493 审查可选意见） | P3 | 内核 | 开放（挂起：注释措辞，只让存量误报多一些，不影响安全） |
| 840 | Worker 编辑器里「可作用的门」分组框按内容收窄（1440 下约 275px），上面的能力分组框占满整行（约 565px），一窄一宽；给这个框加 `align-self: stretch` 或 `width: 100%` 即可（#1440 UX 验收 P3-1） | P3 | 控制台 | 开放（挂起：外观细节，下次动这页时顺带修） |
| 841 | 目标确认对话框里「目标规划器」的三个选项本身已是带边框的卡片，外面再加分组框成了双层框，对话框约 350px 宽、外框又占掉 26px；这一组可以不加框、只保留 legend（#1440 UX 验收 P3-2） | P3 | 控制台 | 开放（挂起：外观细节，下次动这页时顺带修） |
| 842 | 390 / 768 宽度下工作区表固定名称格里已带用途标签，右侧「用途」列仍在，两处重复显示；可在窄屏隐藏「用途」列，或保留（横滚后列不可见时标签才有用）（#1446 UX 验收 P3-1） | P3 | 控制台 | 开放（挂起：信息正确仅冗余） |
| 843 | 内核没带 `details.reason` 时，注册门被拒的兜底说明只列了三类原因（平台网络或本机、解析不出、http:// 连公网），漏了单段主机名和地址不完整（#1450 UX 验收 P3-1） | P3 | 控制台 | 开放（挂起：内核与控制台同版发布，几乎遇不到） |
| 847 | 授权类拒绝（角色、AgentPolicy、AgentProfile、Task 观察范围）和名字不存在类拒绝的门调用是否也写进被拒审计行；#1452 只做平台对 Operation 状态的拒绝（#1452 范围外） | P3 | 内核 | 开放（挂起：统筹 11-18 定 220 只做平台对 Operation 状态的拒绝，其余另行决定） |
| 850 | 没有测试固定 HTTP 错误里带 `details.character`；控制台要按它区分文案，属线上契约，在 `capability-route.test.ts` 那条用例的断言里加一行即可（#1457 的 #493 审查可选） | P3 | 内核 | 开放（挂起：测试缺口，行为已正确） |
| 851 | 存着的定义读不了时，审批页把对 v1 发起的待审请求说成「按旧定义发起，门上现在发布的是 v1」（`lib/always-allow.ts`）：内核在没有定义摘要时 `requestIsCurrent` 返回 false；内核应把「当前定义读不出」单独区分出来，控制台按它改文案（#1459 UX 验收 P3-1） | P3 | 内核 / 控制台 | 开放（挂起：只有存量坏定义才会触发） |
| 852 | 对话草稿里同时有 U+0000 和半个字符时，横幅和按钮只提 U+0000，toast 写「已移除 2 个看不见的字符」，其中一个其实是看得见的残缺字符；移除的结果是对的（#1464 UX 验收 P3） | P3 | 控制台 | 开放（挂起：外观，处理结果正确） |
| 853 | 管理员智能体「选择目标工作区」保存前重读目标后，重读和写入之间还剩一个很窄的窗口：同一个人在两个页面几乎同时点保存，后写的仍会整表覆盖先写的。要完全原子，需要内核给 `set_admin_agent_targets` 加版本号 / ETag 或改成增量 add / remove 接口（#1474 作者提出，遗留 648 的剩余部分） | P3 | 内核 / 控制台 | 开放（挂起：只有同一个人几乎同时在两页保存才会撞上） |
| 854 | 内核：`countFactsByLinkType` 每轮入口对话前跑一次，对工作区全部活跃 Fact 逐行做可见性检查（`link_visible_to_caller` 每行两次：行级安全策略一次，显式谓词一次），本地 30 万活跃 Fact 3.4 s、120 万 13.7 s（约每行 11 µs），索引帮不上；同一成本的另一面：调用者只看得到极少数 Fact 时，最近 Fact 和 `list_facts` 也要逐条检查完不可见的行（120 万里只看得到 10 条时最近 Fact 7.6 s）。方向：a) 可见性按 activity 成组判断（security definer 函数 + 反连接，每个 activity 判一次），要 #501 审；b) 缓存计数；c) 去掉显式的重复可见性判断，只省一半且削减行级安全之外的那层防护，要单独让 #501 审。触发条件：RSI 基线或主机上看到每轮对话里计数这一步超过 100 ms，转「开放（阶段内处理）」（#1471 拆出） | P3 | 内核 | 开放（挂起：等真实信号） |
| 855 | 内核：`buildListFactsQuery` 的注释补一句：`list_facts` 游标页的成本随翻页深度线性增长（行级安全下游标界只能作过滤条件），但不会超过旧的整工作区扫描；目前只写在测试注释里（#493 审 #1471，可选 2） | P3 | 内核 | 开放（挂起：注释） |
| 856 | 内核 / 控制台：`propose_admin_proposal` 里 `worker_definition_version.definition.name`（应 ≤200）和 `ontology_version` 的新类型名（应 ≤128，目标工作区已发布的同类名字豁免）没有长度上限；检查要按目标工作区做，放进分段评估作为新的阻塞原因，需要内核加原因、控制台显示；应用前有人审（#1476 作者提出，遗留 309 的剩余部分） | P3 | 内核 / 控制台 | 开放（挂起：等真实信号，应用前有人审） |
| 858 | 内核 / 控制台：平台清单审核和目录修订对比都只写 binding 哪些键变了，不展示取值（http 的 method / path、cli / ssh 的命令模板和命令模式、参数放在哪里）；「不存在」的回答是否可信取决于请求打到哪里，审核人看不到地址改成了什么。工作区发布声明了这些回答的新版本时仍要人重新确认 `absentAnswersReviewed`（#1485，协调方要求登记） | P3 | 内核 / 控制台 | 开放（挂起：需单独决定展示方式） |
| 859 | 控制台：名字长度按 UTF-16 计数（和内核一致），一个 emoji 算两个，提示里写「字符」时，「多了 N 个」和用户自己数的对不上（70 个 emoji 会显示「多了 12 个」）；可选在这种情况下补半句「emoji 等算两个」（#1484 UX P3） | P3 | 控制台 | 开放（挂起：只在名字里有 emoji 等补充平面字符时出现，提示仍能引导删短，等真实反馈） |
| 862 | 目标步骤的尝试行悬停时显示任务的通用失败说明（含评测保留的内容时写「去掉那一段再试」），和步骤卡片「重试会被同样拦下、要修订计划」的说法略有出入（#1486 UX 复验 P3） | P3 | 控制台 | 开放（挂起：措辞，步骤卡片和顶部说明已给出正确做法） |
| 863 | 内核按名字停用 Operation 时，它的草稿和已弃用的旧版本在 `get_gatekeeper` 里也一起被藏掉，「健康与操作」抽屉里看不到这些草稿（#1495 UX P3） | P3 | 内核 | 开放（挂起：需单独决定停用范围） |
| 864 | 评测防泄漏暂停解除后，因「智能体已暂停」失败的目标步骤卡片仍写「解除暂停后，可以重试这一步」，和顶部「已经解除」不一致；可按 `requesterAgentsPaused` 改措辞（#1497 UX P3） | P3 | 控制台 | 开放（挂起：条件句不算错） |
| 865 | 管理员智能体对话里评测防泄漏拦下的说明写「平台管理员可以在「平台设置」里修改」，读这句话的本来就是平台管理员，可改成「你可以……」（#1498 UX 复验 P3） | P3 | 控制台 | 开放（挂起：措辞） |
| 866 | 从审批页用鼠标点「去给这个门录入我的凭证」进入「系统与授权」后，获焦的「录入我的凭证」按钮没有可见焦点样式，只靠滚动位置指出目标，平台实例多时不好分辨（可给目标行短暂高亮）（#1503 UX P3） | P3 | 控制台 | 开放（挂起：平台实例通常少） |
| 867 | `?credential=` 指向不存在（不在平台实例里）的门时，说明对工作区所有者本人也写「请找工作区所有者确认」（#1503 UX P3） | P3 | 控制台 | 开放（挂起：措辞） |
| 869 | 「连不上平台」页再点「重试」仍失败时，页面和上一次一样，看不出刚又试过一次（#1504 UX P3） | P3 | 控制台 | 开放（挂起：少见） |
| 870 | 门「未声明校验摘要」只在门详情抽屉里看得到，「系统与授权」的系统卡片上没有提示，要逐个打开抽屉才知道（#1506 UX P3） | P3 | 控制台 | 开放（挂起：可用性） |
| 871 | 「我的草稿」里带「丢弃」的过时草稿行在 1440 宽时从 97px 变成 125px，「草稿」标签换到「已有更新的 vN」下面、不再右对齐；选中这一行后把指针停在「丢弃」上，行按钮仍是选中底色而「丢弃」那一截变灰（#1508 UX P3） | P3 | 控制台 | 开放（挂起：外观） |
| 873 | 很多门都不回答时，就绪卡展开后每行重复同一句，可按原因合成一组（#1510 UX P3） | P3 | 控制台 | 开放（挂起：可用性） |
| 874 | 被平台暂停的门在就绪卡标「用不了」、在「系统与授权」标「平台已暂停」，两处标签不一致；「平台已暂停」的说明只在悬停提示里，触屏和键盘看不到（#1510 UX P3） | P3 | 控制台 | 开放（挂起：措辞） |
| 875 | 英文界面里「用不了」有两种写法：门卡片「你」标签写 "You: Unusable"，「谁能用」成员行和就绪卡写 "Not usable"；中文两处都是「用不了」（#1514 UX P3） | P3 | 控制台 | 开放（挂起：措辞） |
| 876 | 任务列表行标题读任务输入时只认 need、intent、message、prompt、summary、task 这几个键，输入只有 text 等其他键时原样显示 JSON 片段；`invoke_worker` 的 input 和目标计划步骤的 input 形状不受约束，真实入口会产生这种输入（#1516 UX 旁注） | P3 | 控制台 | 开放（挂起：外观） |
| 877 | 读者自己对某个自接门是 unreachable 时，内核不给这个门的健康状态，「谁能用」里其他成员的行也拿不到门健康，门不回答时仍按各自访问状态显示，不写「用不了」（读者自己那行已说明原因）（#1514 控制台审查记的已知边界） | P3 | 控制台/内核 | 开放（挂起：少见） |
| 878 | 试验工作区对话列表就绪条人称不统一：标题写 "The entry agent (New chat)"，下面 Worker 缺项仍写 "Your entry agent…"，中文未授权缺项写「你的入口 agent」，读得懂（#1519 UX P3-2） | P3 | 控制台 | 开放（挂起：措辞） |
| 879 | 390 宽度下对话页列表只占约 300px，右边约 90px 是空的详情窗格，普通工作区也一样（既有，#1519 UX 发现） | P3 | 控制台 | 开放（挂起：外观） |
| 881 | 平台停用、删除门实例或回滚建它的平台变更自动取消门实例启用申请时，结束原因只记在平台审计里；工作区审计看得到申请，看不到它为什么结束（申请行自带 `cancel_reason`，工作区可读）（#1521 UX） | P3 | 内核/控制台 | 开放（挂起：需要系统 actor 设计，不为此放开跨平面写） |
| 882 | 审计「这一轮的工具调用」在部分调用记录读不了时，上方写「共 N 个」、下面写「另有 M 个读不了」，「共」会被读成总数，有读不了的时应写「列出 N 个」（#1521 UX） | P3 | 控制台 | 开放（挂起：少见） |
| 883 | 连接申请行里启用预览出错时，错误框和通栏「启用」按钮挤进请求行，「拒绝」漂到右侧（#1521 UX） | P3 | 控制台 | 开放（挂起：外观） |
| 884 | 英文界面「待启用的平台实例」表头和「平台 → 集成」页两张表的表头 "Operation 数" 没翻译（#1521 UX 发现，既有） | P3 | 控制台 | 开放（挂起：措辞） |
| 885 | 门实例启用申请被所有者拒绝后，申请人那里只会重新显示「申请启用」，看不到被拒；以后给申请人只读自己申请的读口，或在 `myEnableRequest` 旁带回最近一次结束原因（#1521 控制台负责人可选项） | P3 | 内核/控制台 | 开放（挂起：可用性） |
| 886 | Worker 详情「可作用的门」下方提示里，第二段小标题（「另外，委派出去后它也用不了这些门：」）紧贴上一条的修复链接，没有间距（#1523 UX 复验可不改项） | P3 | 控制台 | 开放（挂起：外观） |
| 887 | 对话里助手回复的 Markdown 脚本块取不到时，回复里的表格、列表、粗体以原始标记显示，界面也没有提示刷新后能恢复正常（#1525 UX 发现） | P3 | 控制台 | 开放（挂起：少见） |
| 888 | 能力目录与 Worker 的空状态对没有对应按钮的角色（审计员、成员）仍提示「新建草稿」「从模板创建」（#1527 UX 发现，既有） | P3 | 控制台 | 开放（挂起：措辞） |
| 889 | 页面渲染出错时路由兜底也写「脚本没有取到…刷新即可恢复」，这是 #1525 的兜底文案，原因说错（#1527 UX 发现） | P3 | 控制台 | 开放（挂起：少见） |
| 890 | 「平台 → 用户」列表里已移出的成员资格芯片只靠灰色和悬停区分，触屏看不到（#1527 UX 发现，既有） | P3 | 控制台 | 开放（挂起：可用性） |
| 891 | 连接申请紧凑行里的「撤回」是 ghost 按钮，挨着「刚刚」像普通文字（#1521 UX 可不改项） | P3 | 控制台 | 开放（挂起：外观） |
| 892 | 审计列表里连接申请的「拒绝」和「撤回」读起来一样，原因只在负载里（#1521 UX 可不改项） | P3 | 控制台 | 开放（挂起：措辞） |
| 894 | announce 心跳无条件把探测写下的 `gate_instances.health = 'unreachable'` 改回 `ok`：同一个 health 有两个来源、说法不一致（`application/gates/store.ts` 的 announce 更新对比 `recordGateInstanceCheck`），现在的产品语义是「announce 就算活着」（#1530 后查 893 根因时发现） | P3 | 内核 | 开放（挂起：语义待定） |
| 896 | 「平台 → 门实例」待对齐说明的英文 "still publish another definition than the manifest the gate now runs" 不顺，可改为 "still publish definitions that differ from the manifest the gate now runs"（#1541 UX 建议） | P3 | 控制台 | 开放（挂起：措辞） |
| 898 | 「健康与操作」里收起的换地址结局点开后，框内又出现一次标题和时间，和折叠头那一行重复（#1542 UX 验收） | P3 | 控制台 | 开放（挂起：外观） |
| 899 | 390 宽时平台「已结束的换地址申请」折叠头里标题和「（最近一条：…）」并排成两栏、各折成两行，窄屏应让「最近一条」另起一行（#1542 UX 验收） | P3 | 控制台 | 开放（挂起：外观） |
| 903 | Handle 列表里平台持有的行不区分是对话还是任务，也不链接到对应的对话或任务（#1547 UX） | P3 | 控制台 | 开放（挂起：可用性） |
| 904 | `list_external_runtimes` 不显示会话备注和短编号，平台管理员在「集成 → 外部运行时」吊销时同样分不清同类会话（#1549，协调线程决定） | P3 | 内核 | 开放（阶段内处理：168 关闭前做） |
| 905 | 主机命令 `issue-service-handle` 不能带 `--note`，主机上签发的服务 Handle（如采集器）没有备注（#1549，协调线程决定） | P3 | 内核/运维 | 开放（挂起：可用性） |
| 907 | #1549 之前写入的审计参数副本、Turn 报告、Decision 和工具调用记录里，平台 API key 贴进自由文本参数时是原文（以前的删减规则认不出平台 key 的格式）；#1549 起新写入的会遮住，升级清洗只按行 id 计数（`turnReportKeyShapes` 等 3 类），不改写：要拿计数结果和仍有效的 key 比对、轮换受影响的 key，再定存量怎么处理（#501 存量观察，协调线程决定） | P3 | 内核 | 部分关闭（#1553，e9e69cf：升级清洗多只计数类别 `auditPayloads`，并在改写之前读全库、把每个平台 API key 形状与仍签发着的 key 按哈希比对，只按 id 列出（表和主键、Principal、用户），汇总行带 `liveApiKeys=`；开放：升级后按 release.md §3.208 逐个轮换列出的 key，再复跑到 `liveApiKeys=0`（主机，维护者决定）） |
| 908 | 「门实例」一词两种口径：平台概览的「门实例」计数统计各工作区注册的 Gatekeeper，「集成」页的「门实例」统计平台实例，同一个名字数的不是同一种东西（#1551 UX 验收发现的存量问题，`console-ux/archive/acceptance-1551.md`） | P3 | 控制台 | 开放（挂起：措辞） |
| 909 | 同一个 CI 栈里，平台概览的服务健康写 llm-proxy「健康」，「运行状态」页写 llm-proxy「不可用」，管理员看到相反的健康结论；先查两处的探测来源（#1551 UX 验收发现的存量问题，`console-ux/archive/acceptance-1551.md`） | P3 | 控制台/内核 | 开放（阶段内处理：可观测性正确性，控制台 owner 排在遗留 902 之后） |
| 911 | 旅程 08 的两条准备调用（`update_gate_instance`、`set_connector_mode`）在每个角色的循环里各跑一次，四个角色共 8 次，幂等但每次都写一条平台审计；可挪到 `test.beforeAll` 或只在第一个角色时跑（#1551 #488 可选，作者认为不挪） | P3 | 控制台/测试 | 开放（挂起：只影响 CI 审计条数） |
| 912 | 已接受风险：任何工作区 owner 都能经 `lookup_users` 按子串（至少 2 个字符）逐步列出全平台可添加用户的登录名和显示名；收窄匹配挡不住按前缀逐步列出，只会伤正常用法。补偿控制：只回登录名和显示名（与 #517 的字段清单一致），每次最多 20 条，每次调用写一条带查询原文的审计行（#1556 #493 建议记下，#501 审后维持现状；`platform-admin-design.md` §5） | P3 | 内核 | 已接受（审查结论，不排期） |
| 913 | `handleNoteFrom` 的注释说「保存和列出的总是审计行里的那份」，#1560 之后列表和签发结果经 `shownHandleNote` 读出，不可见字符显示为 `\u{XXXX}`，与存下的原文不再逐字相同；注释需改成「存下的是审计行那份，读出按自由文本显示」（#1560 #493 可选） | P3 | 内核 | 开放（挂起：注释） |
| 915 | 工作区所有者在「添加成员」里查找时看不到某人「曾被移出本工作区」（平台管理员能看到）；把移出过的人加回来，他以前的草稿和目标拿不回来，所有者事先不知道。这是本工作区自己的历史，告诉所有者不算泄露。需内核在 `lookup_users` 结果里带标记、控制台显示（#1561 UX 建议） | P3 | 内核 + 控制台 | 开放（挂起：需单独决定） |
| 919 | 纯文本里两层转义的 `\\\"…\\\"` 和转义的 JSON 键值 `{\"password\":\"…\"}` 实时露值（main 上就有）；修好并在写入时也整体遮住以后，存量修复按遗留 906 第二步的方式在下一版去掉（#1575 #501 P3-2、#493 可选 2，协调线程分诊） | P3 | 内核 | 部分关闭（#1577，79b53c4：两层及以上转义的值、转义的 JSON 键值写入时整体遮住，不带引号的值不再取走收尾 `\"` 的 `\`，release.md §3.213；开放：第二步，去掉存量修复 `repairSplitQuotedMasks` 及它在 scrub-raw-secrets、`rescrubStoredToolCallResult` 里的两处调用和 release.md 的相应说明。第二步改期（协调线程 2026-11-28 定；#1639 原想做这一步，凭据席位拦下，修复保留）。开启条件改为两条：(1) 主机从 v0.70.1 升上来、带修复的存量清洗跑过，计数进升级报告；(2) 遗留 990、993 修好：已满足（990 #1650、#1651；993 #1656，2026-11-29）。第二步的说明要写去掉修复后写入时还露、原来只靠修复遮住的几种（凭据席位在 #1656 的条件）：形状 B（C 在界内有配对，大样本 1,472,224 行里 2 行，凭据席位接受不修）；C 离外层收尾超过 256 个字符（大样本 0 行，单测钉着）；文字里本来就有的 `[redacted]"` 后面同一行跟着没配对的 C（修复遮、F1' 不遮，不修，topic=split-repair-literal-mask，各样本 0 行）。收尾之后先遇到不带转义的 `"`（第三种）和 `'` 修复也不遮，不在这本账里。这些都由脱敏验收的 `rep` 门量（比的是 v0.70.1 加它的修复），第二步的 PR 用它报数。凭据席位 #1639 的数：32.8 万行探针上，去掉修复后 v0.70.1 写下的行多露 376 行，CI 样本 170 行，工具调用记录和真实格式语料是 0） |
| 920 | 实时 `chat.stream` 分段时，名值对的值本身又是另一个密钥名的写法（如 `TOKEN=--password --password …`）会露出整段脱敏遮住的值；落库的消息是遮住的（main 上就有；#1575 #501 P3-3，协调线程分诊；一行里混用三四层引号、前一条规则遮住的值改变了后一条规则的读法时，实时流与整段脱敏也可能不同，main 上就有，#1579 #493 复看的三条例子固定在 `secret-stream.test.ts`）；#1586 之后：原先钉住的两行流出来和整段一样，对拍里实时流比整段多露的从每 10 万行 46–54 行降到 1 行，钉住的换成剩下的两行（main 的流也这样切）；#501 复看 #1586 列的那行只在实时流里露的（`\"api_key\\" = \"token: …`），在最终 head 上每对切开都遮住 。#1619 的证据：main 上 13 个生成器流与整段不同的行比 v0.70.1 多 1 到 23 行（每个生成器 4,000 行），v0.70.1 之后改过脱敏源码的只有 948（#1600），看过的例子都是流多遮，流多露的行两边一样多；`stream-baseline.json` 记着这些数，1b 重测时用 `run.mjs --write-stream-baseline` 重写。阶段 1b 后重测（#1631）：CI 小样本上流与整段不同的行 196 → 17（v0.70.1 105），流比整段多露 0；剩下的是名字紧跟在被遮的 key 后面、切在名字和值之间：值都遮住，转义引号的值流露出引号和行尾，整段遮到行尾；T 的跨段行状态遮不住，20 行钉成已知用例。#1647（阶段 2 第一项）之后：单测钉的五个名字紧跟在被遮的 key 后面时，流在每个切点都和整段一样；只剩 `Cookie`、`Authorization` 头紧跟 key、值是转义引号时整段不是不动点的一例（单测钉住，main 上本来如此；合并线程 2026-11-28 定收窄不关、不另开新号） | P3 | 内核 | 开放（挂起：只剩一例，落库已遮） |
| 923 | 同一行没收尾的纯引号值（`password="…`、`password: '…`、`export API_TOKEN="… cut`）不算值，值留下（main 上就有）；这样的引号常是提示语、标签的收尾引号，按值读会误遮代码与提示语（#1577 初版的这两支被 #501 P2-2 撤回）；区分两者可能要看名字前同一行引号的奇偶，实时流扣留也要带行内上下文（#1577 #501、#493 请求登记） | P3 | 内核 | 开放（挂起：待单独设计） |
| 932 | 不带引号的值只在 `,;&\|` 后面停，别处紧跟的下一对照旧被读进前一个值、下一对的值外露：空值后紧跟下一对（`api_key=;password="<密钥>\"`，第二个字符照读），`:`、`}` 这类字符后紧跟下一对（`token: x}api_key="<密钥>"`）；`,;&\|` 后贴着下一对名字写的字算那个名字的一部分（`token=x;abc<密钥>API_TOKEN="…"` 的 `abc<密钥>` 不再当前一个值遮）。前两种 v0.70.0、v0.69.2 也露；在每个字符前都停能遮住它们，代价是值开头就停（#1586 3a4d3cde 被两位审查退回的那版）。实时流仍有极少数行与整段不逐字相同，归遗留 920（#1586 作者写进 §3.217 代价与已知限制） | P3 | 内核 | 开放（阶段内处理：与遗留 930 同一处读法，一起看） |
| 944 | 冻结的 v0.70.0 规则何时退役：等现在的规则自己就盖住 v0.70.0 遮的那些，再评估删掉 `secret-values-v0.70.0.ts`、它的测试和下限；在那之前，v0.70.0 误读多遮的地方会一直多遮（#1595，协调线程定 A 时要求的第 4 条） | P3 | 内核 | 开放（挂起：等现在的规则自己盖住 v0.70.0 遮的那些） |
| 945 | 实时流里 5 种病态写法（一行里重复很多 `token: \"password\":` 这样的）要扣到 4,096 个字符的上限才暂停，最后整段替换，不漏；要让它们一路放出，得把 v0.70.0 那一读改成跟着推送增量地读（#1595，release.md §3.219 代价） | P3 | 内核 | 开放（挂起：等真实信号，协调线程 939 耗时定 1） |
| 946 | 下限对齐时，替换在两个遮罩之间留下的字按「前一段之后第一处」放回（`placeIn`），可能落在另一读遮住的字上，跟着多遮一个字；这一处遮不遮还随同一段别处有没有两读不同的写法而变（`{"x'passwordx9":"'\"API_TOKEN=","x passwordx":"<密钥>…"}` 后面接 `\ttoken=x,password: "note": ` 时，`"[redacted]"[redacted]"` 变成 `"[redacted]"`）。只多遮，不多露。要精确放置，规则得在写替换时给出原位，冻结模块那一读也要另想办法（#493 复看 #1595 §1，作者选写进 §3.219 代价） | P3 | 内核 | 开放（挂起：只多遮不多露；出现可读性投诉或审计排查受阻时再升级，协调线程 11-26 定） |
| 947 | 下限计数里，`WROTE_OTHER` 单独成一段时走 `hide(false)`，会在 `own` 已经数过的匹配上再加 1；现在没有规则写出 `WROTE_OTHER`，生成器上 15 万行一次也没走到（#493 复看 #1595 §2 可选，作者不改） | P3 | 内核 | 开放（挂起：现在走不到；哪条规则写出这样的替换，由那个 PR 一并处理计数） |
| 953 | 词中间的反引号被读进紧贴着的字：`` 用 `password="x"y` 写 `` 写成 `` 用 `password="[redacted]"[redacted] 写 ``，代码段合不上，仓库文本里 36 行。改法是 `moreOfTheWord` 的字不收反引号，代价是 `` `token="x"y`<密钥> `` 露出（所有版本都露），190 万行里 1 行比现在多露、不比 main 多（#501 复看 #1597 可选）。阶段 1b 后重测（#1631）：`password="x"y` 遮到行尾，代码段仍合不上；原改法的代价 `` `token="x"y`<密钥> `` 在 1b 上已遮住；按读法推，改 `moreOfTheWord` 之后值收尾后紧贴的 `y` 不是边界，尾部检查照样遮到行尾，代码段也合不上，改了没有好处 | P3 | 内核 | 开放（挂起：只是排版，改了反而多露一行；协调线程 11-27 02:21Z 交内核线程定；阶段 1b 后重测（`redaction-boundary-design-2026-11-27.md` §6）） |
| 954 | `pr-gate merge` 认「只多出合并 main 的提交」时只比文件集合：在 base 也改过的文件里，手解冲突时夹带的改动看不出来，评审裁定仍算覆盖当前 head（#1605 上 #488 发现） | P3 | 合并线程 | 开放（挂起：只在手解冲突时出现，现在的文件级检查已挡住夹带新文件的改动） |
| 955 | `host-upgrade-brief` 不报每个迁移的锁级别，要执行会话自己读迁移 SQL 判断（#1605 上 #488 发现） | P3 | 合并线程 | 开放（挂起：`host-upgrade-session.md` 规则 10 已人工覆盖，等一次主机窗口出现锁等待再做） |
| 956 | 已发布 Skill 版本的「发布依据」里，图谱摘要观察只有短 ID 加复制，没有深链到观察本身（#1569 UX 席位） | P3 | 内核 + 控制台 | 开放（挂起：缺的是一个入口，现有短 ID 加复制可用，没有观察到错误行为） |
| 957 | `IssueServiceHandleSection` 的测试没有备注被拒（`credentials_in_text`）的用例，`IssueOwnHandleSection` 有（#1569 凭据席位） | P3 | 控制台 | 开放（挂起：测试缺口） |
| 959 | 目录里的 Operation 版本和草稿不显示定义摘要，审批人无处对照审批卡上的 sha256（#1608 UX 席位） | P3 | 控制台 | 开放（挂起：缺对照入口，没有观察到错误行为） |
| 960 | `release.md` §3.133–§3.220 归档后，主机会话手册规则 6、11、13 和 `apply-release.sh` 引用的 §3.26、§3.156、§3.193、§3.208 在 release.md 里只剩标题；要么手册第 1 节连归档文件一起取，要么把 degraded 表这类常设内容搬进 release.md 不归档的部分（#1613 #488 席位） | P3 | 主机 / CI | 开放（阶段内处理：下次主机升级前做） |
| 963 | 门遮了几次只记进门自己的日志，内核审计里没有；要进审计得改门→内核的回答契约，结果里带一个计数（#1618 凭据席位） | P3 | 内核 | 开放（挂起：门日志已记次数；进审计和阶段 1b 的两个计数字段一起设计） |
| 964 | 门按字面值遮凭据时，全数字的值按数字比会丢掉前导 0：`00000123` 会把回答里所有等于 123 的数字遮掉，`00000000` 遮掉所有 0。只多遮；改法是只在 `String(Number(value)).length >= 8` 时按数字比（#1618 凭据席位复核） | P3 | 内核 | 开放（挂起：只多遮，带前导 0 的全数字凭据很少；下次改 gatekeeper-base 这个文件时顺手改） |
| 967 | 门工具结果给模型前按字符从头截断（`truncateToolResult`，16,000 字符，遗留 75 的前一半），截在 JSON 中间：不说共几项、看到几项，也不能续取；内核拿到的是完整结果，所以图里的对象是全的而 Worker 按不全的列表下结论。单次结果上限与单 Task 预算也不成比例：预算把每次模型调用的输入、输出、缓存读写全额累加（`recordWorkerRunUsage`）；维护者在控制台读到两个 Task 分别报告了 20 次与 11 次工具调用：主因是起始上下文被重读二十来次，大结果只是其中一部分（设计 §1.4）。要一个小设计：数组结果按项截断并写明「前 N 项，共 M 项」；列表类 Operation 的过滤与分页参数约定；截断上限与预算口径（缓存读是否全额计）要不要调。与 808、367 相邻（维护者 2026-11-27 在 v0.70.1 主机试验工作区实测，核实线程对照仓库核过） 。966 的另一半「给模型的 JSON 不缩进」并入本行阶段 1（#1622 §5 的分工；#1625 只改了门） | P2 | 内核作者（实现分阶段，排在 966 之后，968 一并排，协调线程 2026-11-27 定） | 开放（方案已入库：`docs/tool-result-and-budget-design-2026-11-27.md`（#1622），分阶段实现；**阶段 1 已合入**（#1629，2026-11-28 合入，9e67893，release.md §3.225：门工具结果按整项截成紧凑 JSON、Worker 在预算用完前被提醒上报），后续阶段待做；计法、自动续作、日成本上限三项默认由协调线程 2026-11-27 按维护者的方向定，维护者可撤回） |
| 968 | Worker 上报的 `factsToAssert` 只能用已发布本体声明的 LinkType，但 Worker 无从知道这套词汇：worker 模式只注册门工具和 `report_result`，`list_types` / `validate` 不在 Worker 的能力上限里，内置包的提示词与 Skill 不提词汇，`undeclared_link_type` 的拒绝不带已声明的名字，带着被拒条目的上报照样完成 Task、没有改正机会。`reject` 模式的工作区里靠模型猜，猜错一条不写（v0.70.1 主机试验工作区实测：两个内置 Worker 自造的 LinkType 全部被拒；带 `result_mapping` 的门调用写的观察事实不受影响）；`warn` 模式下同一原因表现为 I-S5-1 增长（530）。默认做法（协调线程 2026-11-27 定，维护者可撤回）：词汇以工作区已发布本体为准，由平台放进 Worker 上下文（`get_task` 带出对调用方可见的 LinkType 签名与 ObjectType 的标识键，有上限）；`undeclared_link_type` 的拒绝带出已声明的名字；提示词写明 Fact 是有类型的 Link，不属于词汇的结论写进 `findings` / `evidence`（新的包版本）。不为模型猜的名字补本体，不在包里固化词汇表；词汇段上限 4,000 字符、按 Worker 能调用的 Operation 的 `reads` / `writes` 排相关性；同段的相关事实一并给上限（`tool-result-and-budget-design-2026-11-27.md` §5）（维护者 2026-11-27 在 v0.70.1 主机试验工作区实测，核实线程对照仓库核过） | P2 | 内核作者（与 967 一并排，在 966 之后，协调线程 2026-11-27 定） | 开放（**平台一半已合入**（#1633，2026-11-28，b3824b0，release.md §3.227：`get_task` 的 `ontologyVocabulary`、Worker 上下文的词汇段与相关事实上限、拒绝时带出 `declaredBetween`）；留着等内置包提示词那一半，与 969 同一个 PR；默认做法协调线程 11-27 定，维护者可撤回） |
| 969 | 内置包三处文字与平台行为不符：ops-base 的说明写「需要重启或修改时，由调用它的助手发起审批」，而入口智能体从不持有执行类能力，要执行得由所有者另外发布一个声明 `request_action` 的 Worker（内置包的 Worker 只读是有意的安全默认，见 `packs/ops-base/3/workers/ops-runner.yaml` 的注释）；knowledge 的 `kb-retrieval` 写「拿不准就搜全部知识库」，嵌入模型不同的知识库一次混检会被目标系统整体拒绝（主机实测），应写成按嵌入模型分组各搜一次、不同组的相似度不互相比较，`retrieve` 的描述也写明；同一 Skill 提到的 `search`、`get_object` 在 worker 模式下没有对应工具（维护者 2026-11-27 在 v0.70.1 主机试验工作区实测，核实线程对照仓库核过） | P3 | 包 | 开放（挂起：随 968 的新包版本一起关） |
| 970 | 管理员智能体读平台状态有三处口径没写给它，v0.70.1 主机上各被报成一次「异常」，核对都不是故障：门实例的 `health` 由门的每次上报刷新，`lastCheckedAt` 只记最近一次手动测试，并排看像是几周前的健康结论；`entryContainers` 只数入口智能体的常驻容器，不含管理员智能体自己的，空闲停掉的不算 running；`egress-proxy` 的 `unknown` 是有意不探测（healthz 只听回环），但 `platform_state_runtime` 的投影丢了说明这一点的 `detail`。做法：在能力描述里写明口径，给 `unknown` 带一个原因码（维护者 2026-11-27 在 v0.70.1 主机试验工作区实测，核实线程对照仓库核过） | P3 | 内核 / 管理员智能体 | 开放（挂起：没有错误的平台行为，只影响管理员智能体的解读） |
| 971 | 目标之外，Worker 用 `invoke_worker` 起的每个子 Task 各拿一份默认预算、不从调用方扣，一个 Worker 起 N 个子 Task 就是 N 份；967 的设计不让这类子 Task 续作，所以没有放大它（内核席位评审 #1622 时读代码得出，`tool-result-and-budget-design-2026-11-27.md` §10） | P3 | 内核 | 开放（阶段内处理：随 967 预算方案第三阶段一起做，在目标剩余预算里分给子 Task，分开做会有两套默认值；协调线程 2026-11-28 定，可撤回） |
| 974 | docker 列表类 Operation 没有过滤与分页参数（按名字、分页；只看运行中的今天已有 `all: false`）（#1625 没修的，内核作者 2026-11-27 提） | P3 | 内核（docker 门） | 开放（挂起：改 `params_schema` 要主机确认一次清单，和下一次 docker 清单改动合在一起（`tool-result-and-budget-design-2026-11-27.md` §5）） |
| 975 | 主机上已发布的 docker Operation 行里存的仍是 #1625 之前的旧描述（#1625 没修的，内核作者 2026-11-27 提） | P3 | 内核（docker 门） | 开放（挂起：描述只是文档，所有者可在目录里改，不值得为它写迁移） |
| 976 | 同一个容器的 `status` 从列表读是「Up 3 hours」，从 `container.inspect` 读是「Up since …」，两处写法不同；早就存在（凭据席位评审 #1625 时提） | P3 | 内核（docker 门） | 开放（挂起：和下一次 docker 清单改动一起统一） |
| 978 | `user.password_changed` 的载荷没记发起修改的那个控制台会话的行 id，按登录追查时对不上是哪次登录改的（凭据席位评审 #1627 时提的可选项，2026-11-27） | P3 | 内核 | 开放（挂起：需要按登录追查时再加） |
| 979 | 平台审计页不显示动作说明：`capability-labels.ts` 里给动作写的说明（含 #1627 给 `user.password_changed` 加的）在那里看不到；早就存在（UX 席位评审 #1627 时提，2026-11-27） | P3 | 控制台 | 开放（挂起：既有问题，随下一次审计页改动） |
| 980 | 平台审计页的动作筛选只列键名，输入中文搜不到；早就存在（UX 席位评审 #1627 时提，2026-11-27） | P3 | 控制台 | 开放（挂起：既有问题，随下一次审计页改动） |
| 981 | 计划里写了 `nested` 的目标步骤，它的 Handle 带着 `invoke_worker`（`computeChildHandleScope` 只在没写 `nested` 时去掉），但 worker 模式只注册 `report_result` 和门工具、没有 `invoke_worker` 工具，嵌套子 Task 在扩展里走不到，静默失效（评审 #1629 时读代码得出） | P2 | 内核作者 | 开放（挂起：**第 1 步已合入**（#1635，2026-11-28，cd9e181，release.md §3.228：`parsePlan` 拒绝 `nested: true` 并说明原因，步骤的 Handle 不再带 `invoke_worker` / `find_workers`），不再静默失效；第 2 步（worker 模式接通 `invoke_worker`，跨 pi 与扩展的边界，要 pi 席位审）等有真实嵌套需求时单独设计，983 绑在它上面） |
| 983 | Worker 模式的 `BudgetTracker` 只读一次 `tokenBudget`，目标步骤里起子 Task 时 `takeChildBudgetFromCaller` 会调低调用方的预算，提醒按旧值算。worker 模式今天没有 `invoke_worker` 工具，调低只能来自扩展之外，扩展里没有可挂的工具事件（内核席位评审 #1629 时提） | P2 | pi 运行时 | 开放（挂起：绑在 981 第 2 步上，worker 模式有了 `invoke_worker` 工具时，在那个工具结束时重读 `get_task` 的 `tokenBudget`，只往小里换） |
| 984 | 按字符截断、不是完整 JSON 的工具结果，缩短说明仍在末尾（措辞是「上面…」，放末尾才对得上），长的在 390 宽要滚到底才看到（UX 席位评审 #1629 时提） | P3 | 控制台 | 开放（挂起：措辞依赖位置，信息在） |
| 985 | 工具结果的缩短说明是写给模型的英文，中文界面原样显示（UX 席位评审 #1629 时提） | P3 | 控制台 | 开放（挂起：说明是给模型的指令，界面要另做一份译文，信息本身不缺） |
| 986 | 图写入不记被遮了几个值（`withScrubbedProperties` 丢掉了 `redactedValues`），尾部检查 T 遮掉的尾巴数也没地方看；图里的对象和事实属性按 T 多遮，§3.226「代价」已写（内核席位评审 #1631 第 2 条） | P3 | 内核 | 开放（挂起：等阶段 3 的覆盖检查一起定） |
| 987 | 评估运行的 Worker 写 `factsToAssert` 时没有词汇，和真实运行不一样：评估要判它写的事实时，评出来的不是生产里的样子（#1633 没修的，内核作者 2026-11-28 提） | P3 | 内核 | 开放（挂起：要给就给套件自己冻结的本体，不给工作区的；等有评估要判事实时再做） |
| 988 | 控制台规划器修订的步骤上，`nested: true` 仍显示「可以起子 Worker：它的 Worker 能让别的 Worker 替它做事」（`GoalPlannerSection.tsx`），`plan-step-diff.ts` 也仍把 `nested` 的变化列成一项；新提的修订到不了这里，只有升级前存下、还没确认的修订会这样显示，确认时会被拒并说明原因（#1635 没修的，内核作者 2026-11-28 提） | P3 | 控制台 | 开放（挂起：只在升级前存下的修订上出现，确认时被拒；和 981 第 2 步一起改，到时这行字要么成真，要么去掉） |
| 989 | 修订时和引入它的那次修订相同的条目（`samePlanEntry`）也按 `nested` 拒，升级前写了 `nested: true`、已结束的步骤不能留在原键下，只能从计划里去掉（内核席位评审 #1635 时建议放宽） | P3 | 内核 | 开放（挂起：等主机报告里真有这类目标再做） |
| 993 | 尾部检查把值后面的引号读成外层字符串的收尾、判为干净收尾时，引号后面同一行里的密钥写入时不遮，只靠存量修复按形状遮住（release.md §3.236「仍然露的」；#1650 时内核作者提，修法提案 F1' 已过内核、凭据两席位，各带条件） | P3 | 内核 | 已关闭（#1656，2026-11-29 合入，ca77d37，release.md §3.238：外层收尾之后 256 个字符内先遇到没有配对的转义引号时从值起遮到行尾，整段和流一样；脱敏验收新加 `rep` 门对照 v0.70.1 加它的修复，CI 小样本上卡 0） |
| 994 | `--flag` 后面接 `:`、`:=`，或者隔着空白再接 `=`、`:`、`:=`、`=>` 时（`--token = <密钥>`、`--token: <密钥>`），值规则和尾部检查都不认这种分隔（或把 `=`、`:` 当成值），后面的密钥原样写下；v0.70.1 也有。修法按统一的分隔文法做（提案第 11 节；#1650「不在这个 PR 里」） | P3 | 内核 | 已关闭（#1658，2026-12-03 合入，68110e7，release.md §3.239：`--flag` 与值之间的分隔按 `separators.ts` 的统一拼法读，值规则、尾部检查与流三处一致；已存的符号前带空白的行见遗留 1000） |
| 995 | 评审路由的两个盲区：从目录通配里搬走其中一个文件查不出；新写的碰密钥或审批的控制台文件不会自动进规则（不在名单里的模块以后长出这类代码也查不出）。凭据席位建议的断言（已列文件 import 的 `lib` 模块要么在规则里、要么在 `docs/console/handoff.md` 6.7 有意不放的名单里）能补后一半，代价是前端侧给已列文件加新的 `lib` 依赖都要改 `review-map.json`（#1655、#1657 作者报，协调线程定为登记 P3） | P3 | 主机/CI（评审路由） | 开放（挂起：本周新 P3 已超过 10 条，按 dev-loop §4 默认挂起，协调线程可改档） |
| 996 | 能力注册表里没有标出结果带密钥的能力，评审路由与控制台只能按文件路径判断哪些地方会显示一次性密钥（#1655 作者建议，作者建议的档是「挂起：shared 的设计决定」） | P3 | shared | 开放（挂起：本周新 P3 已超过 10 条，按 dev-loop §4 默认挂起，协调线程可改档） |
| 997 | `docs/console/handoff.md` 6.7 列的其余仓库机制还没跟上前端分工：PR 模板、可用性标准的措辞、能力矩阵「待前端适配」计数、`dev-loop.md` 的前端侧角色、巡检项（#1654 作者建议，可合成一个 PR） | P3 | 文档 / 闭环 | 开放（挂起：本周新 P3 已超过 10 条，按 dev-loop §4 默认挂起，协调线程可改档） |
| 998 | 评审路由整文件列入的代价：大的共享文件（`lib/format` 等）里只有一小段决定凭据或审批的显示，整文件列入会把大部分控制台 PR 送到凭据席位，不列又盖不住那一段；要先把那一段拆成独立文件再列（`status-tone` 的同类已是 `docs/console/backlog.md` C-003；#1657 作者，可选建议第二次出现，topic=route-whole-file） | P3 | 控制台（前端侧）/ 评审路由 | 开放（挂起：本周新 P3 已超过 10 条，按 dev-loop §4 默认挂起，协调线程可改档） |
| 999 | 注释、PR 正文与 release.md 里写的数和代码或 CI 实测对不上（#1647 凭据席位：§3.233 的行数是更早一版的；#1666 UX 席位：`tokens-contrast.test.ts` 的对比度和表面说法与代码不符）。可选建议第二次出现，topic=doc-figures-stale | P3 | 各作者 | 开放（挂起：本周新 P3 已超过 10 条，按 dev-loop §4 默认挂起，协调线程可改档） |
| 1000 | v0.70.1 已存的 `--flag` 符号前带空白的行（`--token = <密钥>` 存成了 `--token [redacted] <密钥>`），密钥仍在库里，存量清洗看不见：不改写，`rewritten=` 不算，只有空白的也不进 `tailUnproven=`（值带引号的进）；CI 小样本 `formats/flags` 改写后还有 2,273 行露值。不进清洗报告（凭据席位可选建议，topic=stored-flag-sign-overwritten；内核席位同意不加：上限数会把正常的 `--token [redacted] deploy` 一起算进去）。做法：主机跑一次只读的上限计数，不进清洗报告；不归 919 第二步（#1658 主机/CI 席位提出） | P3 | 内核 | 开放（挂起：等主机只读上限计数；数是 0 就关，不是 0 再定是否轮换；随下次主机窗口进维护者主机待办；协调线程 2026-12-03 定档） |
| 1002 | M2：`task.daily_cost_budget_usd` 的默认值是 `null`（`application/task/quotas.ts`），无人值守运行（TR）上线前新工作区要有非空默认值；已有工作区不自动改（#1682 核查） | P2 | 内核 | 部分关闭（#1698，97e785f：新工作区默认上限 $10 与 80% 提醒，task 0017，release.md §3.242；控制台一半随 C-032） |
| 1003 | DG1：内核以数据库超级用户连库（`scripts/host-env-init.sh` 写的连库用户就是 compose 的 `POSTGRES_USER`），RLS 与审计只追加依赖 `SET LOCAL ROLE` 与触发器；改动含主机步骤（#1682 核查） | P2 | 内核 / 主机 | 开放（挂起：触发条件是第一个外部企业部署之前） |
| 1006 | ssh 门模板的参数值用 POSIX 单引号包成一个词（`shellQuote`），对 RouterOS 这类不认单引号的设备 CLI 不起作用，值里的 `;` 会让第二条命令真的跑。148 之后：observe 与声明 low 的 execute 会拒绝（那一段未分类）；声明 medium 的 execute 在有人点过一次「总是允许」后，引擎对门级规则加上 Operation 自己的 `auto_approvable` 在 medium 上也给 allow（`governance/policy/engine.ts`），注入的命令不经人跑；声明 high 的要人批，但卡片按 POSIX 读法看不出第二条命令。修法候选：值里有切点字符或引号就在门上拒绝（不分 mode）；按远端方言配置引用方式；非 POSIX 远端只收 `shellQuote` 原样放过的字符集（#1687 凭据席位要求登记）；另：ssh 模板的位置参数值以 `-` 开头会被远端读成选项，`cli.ts` 有这条拒绝、`ssh.ts` 没有（#1727 X5） | P2 | 门 / 凭据 | 开放（阶段内处理：作者建议不挂起，协调线程可改档） |
| 1007 | 内核不提前拒绝工作区不允许的模型：WorkerDefinition 钉死的模型与入口兜底模型要先拉起运行，到 llm-proxy 才 403，Task 以 `model_refused` 失败（#1693 评审） | P3 | 内核 | 开放（挂起：本周新 P3 超过每周 10 条，下周回顾；协调线程 12-04） |
| 1008 | `list_handles` 不显示 Handle 有没有模型上限，收紧允许模型后分不清哪些长期 Handle 要撤销重签（#1693 评审） | P3 | 内核 / 控制台 | 开放（挂起：本周新 P3 超过每周 10 条，下周回顾；协调线程 12-04） |
| 1010 | 日成本上限值三处各自解析，抽共用函数；`recordUsage` 注释写明 80% 提醒依赖用量批次不并发（#1698 评审，`topic=daily-cost-single-parser`、`topic=daily-warning-concurrency`） | P3 | 内核 | 开放（挂起：本周新 P3 超过每周 10 条，下周回顾；协调线程 12-04） |
| 1014 | 密钥名下的 `null`、空串也算一个密钥值（main 既有），文本规则和 shared 字段规则答案不同；#1700 把它带进字符串里的 JSON 文本，输出里夹着的 `"nextPageToken": null` 会被拒收检查误拒。只多拦，不漏（`topic=null-value-under-secret-name`） | P3 | 内核 | 开放（挂起：本周新 P3 超过每周 10 条，下周回顾；协调线程 12-04） |
| 1015 | 参数 JSON 文本里键规则遮掉的值不进 `secretFieldLiterals`（#1700 正文「已知没做的」第一条，`topic=json-text-args-literals`） | P3 | 凭据 | 开放（挂起：本周新 P3 超过每周 10 条，下周回顾；协调线程 12-04） |
| 1016 | 类：结构化读法以外的文本形状里，按名字认的值仍露（第四次：916、917、1011 已关；这次是 stdout 里夹一行 JSON 日志时，行首 `Bearer`、`--password` 仍露，各读法与 main 相同；`topic=jsonl-line-in-text`） | P3 | 凭据 | 开放（阶段内处理：类遗留，协调线程 12-04 开一个设计决定找四次的共同边界） |
| 1017 | 门对基线合并再查「合并是否就是 git 自动合出来的」（`git merge-tree --write-tree M^1 M^2` 等于 `M^{tree}`），把冲突解决也交给新裁定；compare 的文件列表到 300 个就截断，大栈里纯粹合入 base 的提交会被误拒（方向安全），本地算三点 diff 一并解决（#1702、#1706 主机/CI 席位） | P3 | 主机/CI | 开放（挂起：门现在只用 API，要在合并人的检出里取 PR 对象，是另一层改动；在人的规矩之外再漏一次再做） |
| 1021 | 类：测试没有钉住所说的行为（巡检 12-04：`topic=test-claim-unasserted` 5 个 PR、`topic=untested-change`、`topic=redirect-untested`、`topic=vacuous-negative-assert`）。设计决定（协调线程 2026-12-04）：把「空断言 / 只断言否定」做成守卫（lint 或测试扫描） | P3 | 主机/CI | 开放（阶段内处理：主机/CI 席位，排在 TR2 之后，不抢内核主线） |
| 1024 | `lib/recent-workspaces.ts` 存在 localStorage，不按用户分、登出不清；同一浏览器换账号能看到上一位的工作区顺序（#1695，只影响排序） | P3 | 控制台（车道暂停期间由内核作者做） | 开放（阶段内处理：按隔离底线，内核作者在 TR2 之后先做；协调线程 12-04） |
| 1025 | `AvailableGateInstanceWire` 不带 `credentialMode`，设置 · 连接把用共享凭证的门实例也列成要录入的；要改线上契约，内核加字段、控制台按它过滤，控制台一半随内核 PR 做（#1665 凭据席位，#1695 登记） | P3 | 内核 / 控制台 | 开放（阶段内处理：内核，契约改动走凭据席位；协调线程 12-04） |
| 1026 | 控制台小毛病两处（#1695 主线 UX 验收）：审批中心「动作」页签的计数把本人锁住的那条也算进去；角色确认框取消后，下拉框停在新选的角色上 | P3 | ux | 开放（挂起：本周新 P3 超过每周 10 条，下周回顾；协调线程 12-04） |
| 1027 | `VENDOR_KEY` 的 `AIza[0-9A-Za-z_-]{30,}` 以 `\b` 起、无尾边界，标准 base64 里能在 `+`、`/` 后或 PEM 行首凑出并贪婪吃到下一个 `+`/`/`：observe 参数、管理员提案带 base64 时有小概率误拒，`secret-values.test.ts`「no stretch of a 4 KB standard base64 block」约每 770 次跑红一次（#1662 的 CI 出现过）。修法：`AIza` 改恰好 35 位加两侧边界、`AKIA` 加尾边界，测试改比较文本并加 `+…+` 之间的固定用例。只多遮，不漏（`topic=vendor-aiza-in-base64`） | P3 | 内核 / 凭据 | 开放（阶段内处理：凭据席位定档） |
| 1033 | 平台外壳侧栏在 1440/1280×900 仍溢出 14px，「平台审计」压在淡出边缘下；`nav-fold` 守卫只覆盖所有者（#1711 UX 验收） | P3 | ux | 开放（挂起：下次动侧栏时一起做；协调线程 12-04） |
| 1034 | 平台外壳底部「名字 · 角色」在 240px 宽侧栏里截断，角色看不全（按钮名完整）；早于 #1711（#1711 UX 验收） | P3 | ux | 开放（挂起：下次动侧栏时一起做；协调线程 12-04） |
| 1039 | 两种都有时「通知」在铃铛弹层的标签和面板标题里各出现一次（#1713 UX 验收） | P3 | ux | 开放（挂起：等弹层头部统一调整） |
| 1040 | 平台设置打开定时任务前，显示平台上有多少个生效中的定时任务（#1716 UX） | P3 | 控制台 / 内核 | 开放（挂起：要后端提供跨工作区的计数读取） |
| 1041 | 定时任务页时区写了两遍（#1718 UX） | P3 | ux | 开放（挂起：和目标列表一起调） |
| 1042 | 时间线行首空白（#1718 UX） | P3 | ux | 开放（挂起：下次动时间线时） |
| 1043 | `create_trigger` / `update_trigger` 因流程建不成目标而拒收时给稳定的代码，控制台按代码翻译，不再按内核英文原句匹配（#1718 UX） | P3 | 内核 / 控制台 | 开放（挂起：要内核给稳定拒收码） |
| 1044 | 「一段话」的只读 Worker 由工作区指定（现在按规则选，设计 5.15）（#1723） | P3 | 内核 | 开放（挂起：定时任务 TR 线收尾时与工作区设置一起做；按规则选目前可用、只读，不阻塞；协调线程 12-05） |
| 1047 | RAGFlow 门上传分支没接 961 的注入凭据遮蔽（#1727 X4） | P3 | 门 / 凭据 | 开放（阶段内处理：涉及凭据底线；协调线程 12-05） |
| 1048 | 后端跟进方案写「团队里别的人看结果走目标页」，目标只有所有者和请求人能读（#1727 X6） | P3 | 控制台 + 文档 | 开放（挂起：本周新 P3 超上限，协调线程 12-10；原随 TR2b 后续） |
| 1049 | 禁网 Worker 的启动自检不断言出不去；出站代理来源表的读法挂起到下一次动出站代理（#1727 X7） | P3 | 主机/CI、凭据 | 开放（阶段内处理：下次动入口脚本时） |
| 1050 | 定时任务只读运行默认能出公网（#1727 X8） | P2 | 凭据 + 内核 | 开放（挂起：开放设计决定，S11 阶段出口前由协调线程定） |
| 1051 | `links` 没有入边索引；`search` 整串子串匹配，Worker 启动搜索几乎不命中（#1727 X9） | P3 | 内核、pi | 开放（挂起：等真实信号，同 854） |
| 1053 | 「每次运行」改动时，提议卡片把整段内容连同 Worker 芯片重复一遍，390 宽时占大半屏；「（改动）」紧跟那段话，「现在：」只写旧的那段话（#1726 UX） | P3 | ux | 开放（挂起：本周新 P3 超上限，协调线程 12-10；原下次动提议卡片时） |
| 1054 | 不常见的 cron 原样显示（如「0 3 1 1 *」）（#1726 UX） | P3 | ux | 开放（挂起：等真实提议里出现） |
| 1055 | 待发的切换提示存在模块级变量里，切换失败（R-64 kept）时没清空，之后从不经 `switchTo` 的入口进同一工作区可能补出一条过期的「已回到今天」；读代码推断，未实跑复现（#1728 UX） | P3 | ux | 开放（挂起：只在切换失败后又从别的入口进同一工作区时出现，概率低；下次动这里时在失败分支清空） |
| 1056 | 能力字段已选数不是 0 时，字段本身显式说「只用已勾选的 N 项（不再用平台默认）」（#1729 UX） | P3 | ux | 开放（挂起：等能力字段整体改版时一起做） |
| 1057 | 成员被移出或停用后，他传的附件内容谁都读不到，但仍占工作区配额，直到所有者移除或工作区被清除；停用可撤回、删内容不能（#1731） | P3 | 内核 | 开放（挂起：和 CB6 的重新启用一起定） |
| 1059 | 附件落定那一步一直抛错时，附件一直停在处理中，移除不了、占配额、每分钟重试一次，无次数上限（#1732 内核席位） | P3 | 内核 | 开放（挂起：到 AT4 或出现实例时做） |
| 1061 | 消息下面「已移除的文件」不写原来的文件名（#1733 UX） | P3 | ux | 开放（挂起：附件第二期） |
| 1062 | 触屏上点置灰的回形针没有反馈（#1733 UX） | P3 | ux | 开放（挂起：附件第二期） |
| 1063 | 回形针让输入框里的正文右移（#1733 UX） | P3 | ux | 开放（挂起：输入框改版） |
| 1067 | llm-proxy 流式记账的四处边角：HTTP 200 流里带内的 `error` 事件记成 `completed`、上游关流时最后一帧不解析用量丢失、帧尾的 `\r\n\r\n` 被块边界切开时两帧并成一帧等（#1740 R4） | P3 | llm-proxy | 开放（挂起：下一次动 `llm-proxy/src/usage.ts` 时；凭据席位审） |
| 1072 | worker-supervisor 三处小问题：Task 注册表只增不删、容器退出后删除失败不会重试、退出状态不读 `OOMKilled`；内核在 supervisor 答 404 时不处理，运行占着并发名额直到时长上限（#1740 R9） | P3 | 主机/CI + 内核 | 开放（挂起：RS1 出现实例或下一次动 `task-service.ts` 时；`OOMKilled` 可随 1064） |
| 1073 | 导入路径上的 Operation 描述没有长度上限，重新同步时看不到描述的改动（#1740 R10） | P3 | 门 / 凭据 | 开放（挂起：第一个远端 MCP 门之前） |
| 1075 | 入口记忆里从工作区数据学到的内容，在成员失去该 Source 权限后仍留在其私有记忆里（#1739） | P3 | 内核 + 凭据 | 开放（挂起：第一版不处理，会话文件今天同样如此） |
| 1076 | 缩略图走附件下载路由，每画一次写一行 `attachment.download`（响应 `no-store`，每次重拉原件），真正存下原件的几次被淹没（#1738 凭据席位） | P3 | 内核 + 控制台 | 开放（挂起：下次有人动附件下载路由时顺手做；协调线程 12-10 定修法：缩略图另记一种动作如 `attachment.preview`，原件下载仍记 `attachment.download`，审计只增不减） |
| 1077 | 图片元数据检查还能收紧：按 IHDR 颜色类型核对 tRNS 长度（灰度 2、真彩色 6、调色板不超过 PLTE 条目数）；保留块的长度与次数（IHDR=13 且只一个、IEND=0、VP8X=10、ANIM=6、每种附属块只留一个，或在模块注释写明挡的是工具写的文本）；长度测试补 cHRM 33 字节抓「length >= 32」的变异（#1744 内核、凭据席位） | P3 | 内核 + 凭据 | 开放（挂起：下次改 `image-metadata` 时一起做；本周新 P3 默认挂起） |
| 1079 | 模型调用失败的提示行只在句子里叫人再发一次，旁边没有「再发一次」（#1748 UX 验收） | P3 | 控制台 | 开放（挂起：等重发能力一起做） |
| 1080 | pi 会话把模型调用的错误原样转发到 `message_end` 这一点没有测试守着，#1748 上 pi 席位在 1.1.0 上手工实测过（#1748 pi 席位） | P3 | agent-host / pi | 开放（挂起：下次升级 pi 时在 `entry.sdk.test.ts` 的假模型里加一个 402 用例） |
| 1083 | 内核主池没有语句超时（1069 拆出）；控制台 `purge_workspace` 跑在内核主池上，定数值时要给它留余地（#1751） | P3 | 内核 | 开放（挂起：等 RS1 慢查询样本定数值；协调线程 12-11） |
| 1084 | 审批详情页头「由 … 代表 … · 刚刚」那一行折行后，分隔点落在下一行开头（原有问题，#1756 UX 验收） | P3 | 控制台 | 开放（挂起：本周新 P3 默认挂起，协调线程 12-10） |
| 1087 | `invoke_worker` 前半（prepare）还开一条嵌套连接，起 WorkerRun 已挪到提交后，前半可并进 dispatch 事务（#1764 内核席位 `tx1074-invoke-prepare-orphan`；不算 1074 的 A 档） | P3 | 内核 | 开放（挂起：协调线程 12-11 定随下一个 1074 PR，#1765–#1769 都没做，按规则登记） |
| 1088 | 计数守卫 `tx-external-calls` 把 `import D, { externalCallInTransaction }` 这种默认导入加具名导入的写法误报（误拦方向安全，#1764 主机/CI 席位） | P3 | 主机/CI | 开放（挂起：真遇到这种写法再放宽） |
| 1089 | `afterCommit` 里的拒绝不进审计：提交后被拒，审计里只看得到调用、看不出被拒；第 8 处的 `manifest_changed` 与「没有要刷新的」分不出（#1766 内核席位，afterCommit 模式原有；#1769 只给 `create_connection` 补了失败审计） | P3 | 内核 | 开放（挂起：协调线程 12-11，1074 清零后看是否和第 14、10 处的设计一起处理） |
| 1091 | 只做过预览的秘密之后仍能连别的地址（#1769 凭据席位，`secret-sent-by-preview-stays-usable`）；备选做法：一个秘密只发往一个地址，账本第一次发送时记下 endpoint key | P3 | 凭据 | 开放（挂起：协调线程 12-11；同类第三次出现时归并成类） |
| 1092 | 撤回失败的提示只在英文 message 里，控制台按 code 显示中文，看不到（#1769 UX 席位；建议报错结构加 `credentialLeftOnGate`） | P2 | 内核 + 控制台 | 关闭（#1771，a0e2a75：`create_connection` 的拒绝在 `details.credentialLeftOnGate`（`stored` / `possibly_stored`）里说凭据留在了或可能留在了门上，接入表单显示中文提示去门上清理） |
| 1093 | 第 10 处落库 COMMIT 没提交成的那一支缺反向测试，把 `landedAfterAll` 改成恒真测试照样过（#1769 内核、凭据席位 `site10-commit-readback-negative-unpinned`） | P3 | 内核 + 凭据 | 关闭（#1771，a0e2a75：反向测试带上，`landedAfterAll` 恒真的变异能抓到） |
| 1094 | `host-upgrade-brief --force` 从早于 v0.70.1 的版本试跑时，§3.133–§3.220 不再列出，也不提示去 archive 找（#1763 主机/CI 席位） | P3 | 主机/CI | 开放（挂起：本周新 P3 默认挂起） |
| 1095 | `drill-upgrade.sh`、`operations.md` 里有几处「release.md §3.2」之类的文字引用，标题已删、正文在 archive（#1763 主机/CI 席位） | P3 | 文档 | 开放（挂起：本周新 P3 默认挂起） |
| 1096 | 内核 pino 的 `err` 序列化照抄 pg 错误的 `detail`、`where`，约束失败时会把行内容写进日志（片段正文写入早就如此；#1774 只收了附件处理一处；`onAttachmentExpiryError` 仍是 `app.log.error(err)`，`attachments` 行里有文件名和摘要）。整类做法：`accessLogOptions` 加一个丢掉这两个字段的 `err` 序列化（#1774 凭据席位） | P3 | 内核 + 凭据 | 关闭（#1779，0122766：内核日志里的数据库错误不再带行的值，`detail`、`where` 不进日志，含 `onAttachmentExpiryError`） |
| 1097 | 平台设置的文档开关没说这个平台配没配解析服务，打开前看不出开了能不能用（运行状态页能看到解析服务的状态；#1776 UX 席位） | P3 | 控制台 | 开放（挂起：本周新 P3 默认挂起） |
| 1098 | staging 演练的 `rollback-code` 回退前不删目标版本有、`--from` 版本没有的服务（`docker compose rm -sf`），孤儿容器的 compose 警告让 v0.70.1 的 `ops-runner-yaml` 失败，打出「代码在新 schema 上不通过」的通用 NOTE，误导写回滚说明的人（#1778 主机/CI 席位） | P3 | 主机/CI | 开放（阶段内处理：AT4 作者或主机/CI 席位；一并改 `staging-rehearsal.md` 里「rollback-code NOTE 说明要恢复数据库」那句，#1778 主机/CI 复判） |
| 1099 | 文档里的说法比代码或实测说得更满、或位置不准（topic=doc-claim-inexact，可选建议在两个 PR 出现：#1670 `web-console.md` 写「自己那一行事先就有一句说明」，实际在抽屉角色选择框下面；#1772 设计 §15 写「镜像里…读回 1000」，那时还没有镜像、只在本地按镜像条件试过）。第三次出现时归并成类、开设计决定（dev-loop §4） | P3 | 文档 | 开放（挂起：巡检 12-12 登记，本周新 P3 默认挂起） |

## 5. 更新规则

1. 会话开始：读本文；再读与本次任务相关的 `development-tasks.md` 小节与 runbook。
2. 波次合入、主机验收、发版之后：合并线程在随后的成批记录里更新 §2 状态与证据、§3 进度、§4 增删（节奏见 `docs/runbooks/dev-loop.md` §6）；单会话工作时在同一 PR 或紧随的 docs PR 完成。
3. 关闭遗留的 PR 不改本文，在正文「合入后由合并线程写入的状态」写明关哪条；合并线程在成批记录里把 §4 对应行改为"关闭 + PR 号"。每次发版后（不再等阶段收口）把已关闭的行整行移到 `status-history.md`「已关闭遗留」，§4 只留开放、部分关闭、待主机与已接受的（协调线程 2026-11-27 定，维护者可撤回）。
4. 不写主机别名、IP、路径、密钥、外部系统 ID（公开仓库）。主机升级与验收的报告进 `docs/host-upgrades/`，上面这些写成占位符（`<主机>`、`<检出目录>`、`${NEXTTIME_DATA}`）；账号与工作区写角色名（admin、夹具账号、`stability` 工作区），不写 id 或 id 前缀；密钥类、模型供应商与花费只记在 gitignored 的 `docs/private/`（维护者 2026-11-27 定，约定见 `docs/host-upgrades/README.md`）。
5. 评估、反思、复审写独立文档（`retrospective-*.md` / `code-review-*.md`）并在 §1 登记；本文只链接。
6. §2.1 时间线一个波次或一次发版记一行，不再每个 PR 一行；PR 的明细写进 `development-tasks.md` 的实现说明和 release.md 的对应节。复审、阶段收口、主机应用同样各记一行。只追加，不覆盖历史；新发现按级别加进 §4。§2.1 只留当前与上一阶段，更早的行移到 `status-history.md`（协调线程 2026-11-27 定，维护者可撤回）。
7. §2 的「达成」以验收脚本为准；发现验收未覆盖的缺陷时，不改里程碑状态，在 §2.2 记下盲区、在 §4 立项。
8. 页首"最后更新"只留最近两次更新，更早的移到 `status-history.md`「页首更新记录」——本文每个会话开头都要读，体积直接是 token 成本。
9. 角色、交接、遗留分档、记录节奏、巡检与上主机的流程见 `docs/runbooks/dev-loop.md`；遗留表格式、状态词、新 P3 的档与文档体积上限由 CI `guards` 里的 `loop-ledger` 检查，提醒线与上限在 `docs/state/loop.json`。
