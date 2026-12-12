# development-tasks 归档：S10 实现说明（2026-12-12 移出）

> 2026-12-12 从 `../development-tasks.md` §5h「S10 实现说明」原文搬来，标题与内容未改一字；§5h 的任务表仍在原处。文中的相对链接以原文件所在的 `docs/` 为基准。

### S10 实现说明

**P0 — 本体命名空间不变量 I-P1（遗留 124）+ 两个前置跟进**（#477，2026-10-08 合入）

- `substrate/ontology/namespace.ts`：`assertOntologyNamespace(client, workspaceId, candidateId, definition)` 拿候选定义与
  工作区内**其他每个族的最新已发布版本**比较（与 `loadPublishedLinkTypes` 判定写入时用的是同一口径），ObjectType 名、
  ActionType 名各自不得已被别的族声明，候选自身重复声明也算；LinkType 同名照旧累加签名；名字按种类唯一（ObjectType 与
  ActionType 可同名，`get_type` 的种类顺序已能区分）；草稿不进命名空间（他人草稿不可见，撞名的草稿在发布时拒）。
  两条落库路径都在写之前调用它：`loader.ts` `publishOntologyVersion`（种子、领域包、`install_module` / `upgrade_module`）
  与 `registry.ts` `publishOntologyDraft`（`publish_ontology_version`）。撞名抛 `OntologyNamespaceConflictError`
  （HTTP 409 / WS `illegal_transition`，code `ontology_namespace_conflict`，`conflicts` 列出种类、名字、已拥有它的族），什么都不写。
- 并发：新增工作区级 advisory 锁 `lockOntologyNamespace`，`lockOntologyFamily` 先取它再取族锁——所有发布者同一顺序取锁，
  一个事务连发多个族也不会与另一个发布者死锁；两个族并发发布同一个新名字只有先提交的成功。
- `mergeVisibleOntology` 的"按族 id 靠后者覆盖"保留，但只剩"调用者自己的草稿遮住已发布类型"这一种情形（该草稿发不出去），注释已改。
- 控制台：`ontology_namespace_conflict` 进 `platform-errors.ts` 双语文案；本体提议发布确认框本就走它，能力目录「模块」页的
  安装 / 升级失败也改走它（此前只显示内核英文原文）。
- 遗留 123 跟进 ①：`list_ontology_versions` 的 keyset 从 `(createdAt 毫秒, id)` 改成 `(createdAt 毫秒, id, version)`，游标
  `base64url(createdAt|id|version)`——同一族在同一毫秒里有多个版本时，翻页边界不再跳过后面的版本；旧的两段游标仍可解，
  语义同前（"该 (createdAt, id) 的全部版本之后"）。
- 遗留 123 跟进 ②：core `0041_drop_workspace_ontology_enforcement_allowance` 删掉 0035（R-29）为 v0.38.x 回归套件留的
  "工作区事务可改自己工作区的 `ontology_enforcement`"放行（策略与触发器里那一支）；可逆性判断与探针预期写在 `runbooks/release.md` §6。
- 主机只读预检：`runbooks/release.md` §3.7 的查询（只读事务），列出各工作区里已发布族之间重名的类型；空表才应用。
- 测试：`namespace.test.ts`（纯函数）；`registry.test.ts` 新增 I-P1 三例（草稿发布被拒且仍是草稿、loader 路径被拒且不落行、
  同族新版本与跨族同名 LinkType 照常）与 keyset 同毫秒三版本翻页；原有夹具改为每次用唯一类型名（同一工作区里反复发布同名
  新族，正是 I-P1 现在拒绝的写法）；`write-confinement.integration.test.ts` 改断言工作区事务改不了自己工作区的任何列；
  web `ModulesTab.test.tsx` 断言模块安装撞名显示映射后的文案与原始 code。
- 评审跟进（#477）：`registry.test.ts` 加并发用例——两个连接同时把同一个新 ObjectType 名发布进两个新族，第二个必须在
  工作区命名空间锁上等待（断言 `pg_locks` 里有未授予的 advisory 锁），第一个提交后它被 `ontology_namespace_conflict`
  拒绝，最终只有一个族拥有该名字；不变量巡检（`substrate/audit/invariant-checks.ts`）加 `I-P1`：按"各族最新已发布版本"
  数工作区内同种类同名、属于不止一个族的类型（与 §3.7 主机预检同一查询），进 `/internal/metrics`，对写入点的锁与检查做纵深防御。
- 可逆性探针：`packages/kernel/migrations/reversibility-deltas.json` 声明 0041 有意改变、v0.42.0 套件里两个
  `write-confinement` 断言，由本 PR 的新断言替代（机制见 `runbooks/release.md` §6）。

**K4 — 数据库与身份纵深（遗留 123 车道 K4；单独 PR，core 0042）**（#478，2026-10-08 合入）

- L4-11 余项：四个 `security definer` 函数不再信任调用方给的 `p_workspace_id`。`find_active_fact_for_identity` /
  `latest_fact_invalidated_for_identity` 由图存储直接调用，参数不是 `app_workspace()` 时报 42501（不返回空——"没有活跃
  Fact"会把调用方带进插入分支）；`link_visible_to_caller` / `conflict_visible_to_caller` 是 RLS 谓词，扫描时可能先于策略里
  `workspace_id = app_workspace()` 那一支求值，所以只答 false（隐藏），从不报错。所有调用方都在 `withWorkspace` 里，
  登录角色也设置 `app.workspace_id`，现有路径答案不变；`create or replace` 保留 0035 的授权。
- L4-13：`workspace_gate_links (workspace_id, gatekeeper_object_id)` 改唯一索引；`resolveGateLinkTarget` 唯一匹配的
  Gatekeeper 已关联到别的门实例时，预览与启用都拒绝 `gatekeeper_already_linked`（HTTP 409，什么都不写），索引是第二道墙。
  0035 留到"L4-13 之前"的 `workspace_gate_links` DELETE 授权一并收回（内核无删关联路径，手工解除关联走登录角色）。
  控制台：错误码进 `platform-errors.ts`，启用预览失败的提示改走映射文案。
- 主机只读预检：`runbooks/release.md` §3.8（已有重复关联会让建索引失败、整个迁移回滚）；可逆性见同文件 §6。
- L5-16 推迟：人类主体的 user 在 principal 行插入**之后**才由 `ensureUserForHumanPrincipal` 补上，CHECK 不能延迟；
  改成提交时检查的约束触发器会拒绝大量直接插裸人类主体的测试夹具，还会让可逆性探针里旧套件成片失败。
  理由写在 `users.ts` 该函数注释里，遗留 123 继续记着。
- L1-14 余项（`register-gatekeeper --publish` 补审计）随 W2 P0b"接入路径统一"做（§5h 表），不在本 PR。
- L4 注释漂移：`users.ts` `ensureUserForHumanPrincipal` 注释订正（`create_principal` 早已不调用它；`users` 插入在
  `nexttime_app` 上只有平台事务过得了 RLS）；`gates/store.ts` `findGateLinkByGatekeeper` 注释改为指向唯一索引。
- 测试：`write-confinement.integration.test.ts` 新增 K4 三例（跨工作区调用两个直调函数报 42501、两个谓词答 false、
  `workspace_gate_links` 上存在 `(workspace_id, gatekeeper_object_id)` 唯一索引）并把该表 DELETE 列入已收回清单；`platform-gates.integration.test.ts`
  新增同一端点换 GATE_ID 后预览 / 启用都被拒、不落行、原实例重复启用仍幂等；web `EnableGateConfirm.test.tsx` 新增预览被拒的文案。

**E1 — 结果归因（#480，2026-10-08 合入）**

- **迁移只用 task / worker 模块，不碰 core**（开工时 main 最高：core 0040、task 0005、worker 0003）：
  `task/0006_objective_outcome.sql`——`tasks` 加目标结果五列（`objective_outcome` / `outcome_given_by` /
  `outcome_given_at` / `outcome_revision` / `outcome_previous`，CHECK 保证"全空，或第 1 版无前值，或第 2 版前值是另一值"），
  `worker_runs.skills_recorded`（默认 false，旧行读作"未记录"），新表 `turn_outcomes`（Turn 级目标结果，同一 CHECK）；
  `worker/0004_skill_procedure_attribution.sql`——`worker_run_skills`（FK 到 `skills(ws, id, version)`）与
  `turn_procedure_claims`（FK 到 `procedures`），两表只授 `select, insert`（只追加）。均为工作区 RLS。
- **三类记录的认知地位不同，读模型照实标出**：Skill 加载是内核在建 WorkerRun 的同一事务里写的（`spawn.ts`，
  `resolveSkillsInline` 解析出的版本；重入队的新 run 重新记录），权威；Procedure 是入口 agent 自报，线上
  `basis: 'claimed'`，界面标"agent 自报"，第一次声明为准（`on conflict do nothing`）；目标结果在 Turn 上由请求者
  （`started_by`）给，在 Task 上由委派它的 agent 的 verify 步骤给（只限 `on_behalf_of` 是调用者的 Task、且已终态）。
  目标结果与执行状态分开：`unknown`（无行 / 全空）→ `achieved | not_achieved`，同一给出者可更正一次（第 2 版，保留前值），
  重复同值是 no-op，第三次 409；他人 403；进行中的 Turn / 未终态的 Task 409。线上 `ObjectiveOutcomeWire.basis` 区分判断来源——
  Turn 为 `requester`，Task 为 `agent_reported`（入口 Handle 的 principal 就是用户本人，`givenBy` 因此是用户 id，
  不靠 `basis` 就分不清"人的判断"与"agent 的上报"）；按主体推导，两种主体各只有一条写入路径，不改表。
- **新能力**：`list_chat_turns`（human，观察，auditor 可读）、`mark_turn_outcome`（human，member）、
  `record_procedure_followed`、`report_task_outcome`（entry Handle，进入入口天花板，不进 Worker 天花板）；`get_task` /
  `list_tasks` 的 Task 线上形状加 `turnId` / `turn` / `objectiveOutcome`，WorkerRun 加 `skills`（`null` = 未记录）；
  `chat.message` 加 `turnId`。`discard_draft` 加可选 `reason`（≤ 500 字），随调用自己的 AuditRecord 落库，不另建表。
- **与方案的偏离**：方案写"`report_turn` 可选 `procedureRef`"。`report_turn` 是扩展在 `agent_settled` 时自己调用的，
  模型看不到也传不了参数，所以改成模型可调用的 `record_procedure_followed(procedureId, version)`，归到调用者正在
  运行的 Turn（与 `record_decision` 同一规则、同一 409）；只接受已发布的版本，草稿与不存在都是 404。
- **遗留 123 两项**：嵌套 Worker 的 Task 没有 Turn 归属——已修，`invoke_worker` 由 WorkerRun 调用时继承根 Task 的
  `created_by_activity_id`，不再取调用者此刻在跑的 Turn（`invoke.ts`）。`sources` 每个 WorkerRun 一行无上限增长——
  **不在本批关**：每个写入的 WorkerRun 一个 Source 是遗留 16 认知语义要求的（Fact 溯源到具体的 run），增长与
  `worker_runs` / `activities` 同阶；要收住需要 core 侧的保留 / 归档策略，按"只用 task / worker 迁移"的约束转给
  core 车道（P0 / K4 之后）。
- **入口 agent 的 prompt**：`ontology/entry-agent.yaml` 加了两件工具的用法（照已发布 Procedure 做时先声明；verify 步骤
  报告 Task 结果）。只影响新建工作区的种子；已有工作区的入口定义仍是已发布的旧版本，要在控制台发新版本才会用上。
- **界面**：对话里每个已结束 Turn 的最后一条回复下方一行——自报的 Procedure（标"agent 自报"）与请求者的
  达成 / 未达成按钮，更正一次走 `medium` 确认；任务详情加"结果归因"一节（Task 目标结果、所属 Turn、流程、Turn 目标结果）
  与 WorkerRun 的 Skill 列，旧数据一律显示"未记录"（与"无"区分）；目录与本体抽屉的丢弃确认加"丢弃原因（可选）"。
- **已知缺口**：入口 agent 自己挂载的 Skill（agent-host 运行时加载）不记录，`worker_run_skills` 只覆盖 WorkerRun；
  对话超过 500 个 Turn 时只有最新 500 个显示结果控件。
- **验证**：`attribution.integration.test.ts`（真实 Postgres，10 例：加载记录与重入队、旧 run 为 `null`、弃用 Skill 不记、
  嵌套 Task 继承根 Turn、Turn 结果的首标 / no-op / 更正 / 第三次 409 / 他人 403 / 进行中 409 / 不可见、DB CHECK、
  Procedure 首声明为准与草稿拒绝、Task 结果的终态与归属）；内核全量（合入 main 后）180 文件 2142 例通过。主机侧：应用迁移、S1–S4、
  真实模型回归待维护者主机执行。

**U1 — 版本感知（#479，2026-10-08 合入；遗留 125 / 126 + 车道 D1）**

- **ReleaseChannel 记录**（`packages/shared/src/release-channel.ts`）：生产方与消费方共用一个 zod schema。`schema: 1`、
  `platform.releases`（schema 上限 50 条，CI 实际写最近 20 个发版；每条：版本、发布时间、内置 pi、相对上一版新增的迁移 `core 0041` 形式、是否 breaking、
  发版页链接）、`piUpstream`（上游最新、检查时间、SDK 套件 pass / fail、失败摘要、最早内置它的发版、运行链接）。每个字符串
  都有格式或长度上限，链接只能是 GitHub 的发版页或 Actions 运行页；文件上限 64 KiB。与方案 §4.2 示例的差别：发版说明只给
  链接 `notesUrl`、不带正文（伪造的记录最多误导提示，注入不了文字或外链）。
- **CI**：`scripts/release-channel.mjs` 从 git 标签算出各发版的事实（`git show <tag>:pi.version`、两标签间新增的迁移文件、
  CHANGELOG 该版本小节有无 `BREAKING`），用共享 schema 校验后才写文件；`.github/workflows/release-channel.yml` 下载上一份、
  重算、上传到滚动的 `channel` 预发布（不动各版本 tag 的资产；`channel` 标签打在仓库根提交上，主机 `git describe --tags`
  永远先找到 `vX.Y.Z`）。调用方两个：`release-please.yml` 在镜像发布成功之后（只更新平台半边，pi 半边沿用上一份；
  `bundledIn` 每次重算），`pi-drift.yml` 每晚（写 pi 半边）。漂移检查成功路径：`latest ≠ pinned` 且通过时开 / 更新一个
  `pi-upgrade-available` issue（不开 PR），`pi.version` 追上后自动关；无人消费的 `pi-drift.json` 产物删除。job 级
  `concurrency: release-channel-feed` 保证两个调用方的读改写不交错。W1 不签名（方案 §4.2 ①）。
- **主机 `update-feed`**（`deploy/update-feed/update-feed.sh`）：`curlimages/curl:8.22.0` 钉 digest，uid 10002、只读根、
  `cap_drop: ALL`、无 secret、无 docker socket、只挂脚本与 `config/update-feed/`，独占一个非 internal 网络直连 GitHub
  （不经 egress-proxy）。只用 https（含重定向）、60 s 超时、64 KiB 上限，写临时文件、成功才原子替换；失败保留上一份并
  1 小时后重试，成功后 24 小时再取。目录由 `host-env-init.sh` 建成 10002 专属 0755（`apply-release.sh` 也补建）；内核经已有的
  `config/` 只读挂载读 `/data/config/update-feed/channel.json`。`scripts/validate-compose.mjs` 把这些约束全部钉住。
- **内核 `platform_updates`**（`application/platform/updates.ts`，platform 平面、observe）：每次读先查大小再按 schema 校验，
  不合规 = `invalid`、不用其中任何字段；`feedFreshness` 取文件 mtime（最后一次成功下载）超 48 h 或记录 `generatedAt` 超 72 h
  （CI 停写，例如定时工作流被 GitHub 停用）即 `stale`，陈旧记录照用。`platformUpdate` 按 `KERNEL_VERSION` 解析出的
  `vX.Y.Z` 比较（`dev` 构建不判断"更新"），给出跨越的迁移（按应用顺序）、是否 breaking、准确命令
  `sh scripts/apply-release.sh --pull vX.Y.Z` 与回滚目标；`piUpdate.state` 五态：`up_to_date` / `pending_release`（①）/
  `incompatible`（②）/ `released`（③ 已有更新的平台发版内置它，提醒归平台发版）/ `unknown`。`pi_drift` 与它共用
  `readPiVersions`。无迁移。
- **控制台**：概览顶部 `UpdateReminder`（新发版：版本、内置 pi、迁移、breaking、发版说明、折叠的升级步骤与回滚目标；pi 待发版；
  pi 不兼容；版本信息陈旧 / 异常），每条"知道了"按版本键存 localStorage（换版本或换状态再出现）；没有任何升级按钮（决定 2 / 3）。
  「pi 运行时」卡片加「上游最新 pi」一行；运行状态页加「版本信息」块（`updateFeed` 状态机：fresh / stale / invalid / missing）。
  W2 余项：侧栏提醒点、四版本并排。
- **复核后续（#489，2026-10-08 合入）**：陈旧原因由内核给出（`feedFreshness.staleCause`：`download` 先于 `ci`），前端不再用浏览器时钟重判 48 h；每条发版记录带 `previousVersion`（紧挨着的上一个 tag，必须早于本版），只有主机版本早于窗口起点才标"迁移列表不完整"，旧记录没有该字段时退回"最旧列出的发版"；内核用 `ReleaseChannelReaderSchema` 读取（已知字段照旧严格、未知字段逐层剥离、不拒收也不使用），CI 仍用 strict 的 `ReleaseChannelSchema` 校验产出，`schema` 只在不兼容变更时提升；`UPDATE_FEED_URL` 只在 fork 时覆盖，且必须是该 fork 的 GitHub release 下载地址。
- **验证**：内核单测 16 条 + 集成 3 条（真库）、共享 schema 单测、脚本 `node --test` 6 条、web 单测；本地起真实内核
  （`AGENT_RUNTIME=fake`）与 vite 截图核对概览 / 运行层 / 运行状态的亮暗、1280 / 390 两档与五种状态；`update-feed` 脚本在
  钉住的镜像里以 uid 10002、只读根实测成功、404、超限、非 https 四条路径。主机步骤与四种状态的核对见 `runbooks/operations.md` §16。

**云端预发（#488，2026-10-08 合入）**

- `scripts/staging-rehearsal.sh` + `.github/workflows/staging.yml`：一次性 runner 上本地等价于 `drill-install.sh`（不走 SSH、镜像用
  `pull-images.sh` 验签）+ 运营者一次性状态（工作区、`ops-assets` 域包、采集器 Handle、`config/egress-sources.json` 交给 uid 10001、
  docker 门实例 enabled）+ 上一个发布版自己的验收作基线（失败重跑一次，显式 `STEP … RETRY`；apply 阶段从不重跑）+ 目标版本自己的
  `apply-release.sh` 副本。非 tag 目标打本地不推送的 `vA.(B+1).0-staging.<sha>` tag，退出时删除；RagFlow 门经 staging overlay 移出默认 `up`。
  `--disposable-host` 必填，拒绝在已有容器或非空工作目录的主机上跑。
- 真实模型回归：`plan` job 在进入 environment 前把 from / to / sha / runs / 配额写进 run 名称和摘要，`real_model` 要求从 main 触发、`to` 只能是存在的 `vX.Y.Z` tag
  或 main 上的提交；模型 id、供应商名、上游 URL、key 值全部 `::add-mask::`，上传的 artifact 先逐一 scrub。
  2026-10-09 维护者取消 `staging-real-model` 的 required reviewer（长期自动化回归不依赖人工批准）；剩下的控制是
  main-only、被测版本限制、`runs` ≤ 10 与 `token_budget` 配额，都只管单次运行（`staging-rehearsal.md` §4）。
- 预演抓到的两个产品缺陷：`config/egress-sources.json` 属主（#491）、Turn 结束顺序竞态（#493）。预演脚本里的 chown 在 #491 后变成无害的重复。
- **真实模型阶段补齐（2026-10-09，#496–#502）**：
  - #496：真实模型的 key 写成 provider key 文件（与主机 R-24 的布局一致），装栈前先校验；结束时打印用量与花费（`STEP real-usage`）。
  - #497：`accept_s2 --real --extended` 加 6 个场景：跨入口容器重启的会话记忆、Turn 中途停止、审批被拒、入口 agent 的 docker 观察、
    Worker 自己的出网、两个主体同时对话；判定规则同核心场景（只看结果、每个跑 `--runs` 次、零成功即失败）。workflow 的 `extended` 输入接到它。
  - #498 / #499：`staging-real-model` 不设 required reviewer（见上一条）；`token_budget` 限 1–10000000，同一时间只允许一个未结束的真实模型 run，
    这些都只管单次运行，累计花费靠供应商侧限额（`staging-rehearsal.md` §4）。
  - #500：`--real` 必须是不含空白的 `<provider>/<model id>`；gen-models 之后核对 models.json 里有这个 provider 和 id（只打布尔值与计数）；
    `accept_s2 --real` 在场景前先跑一个冒烟 Turn，失败时打印入口容器的状态与输出尾部（`DIAG` 行，长 token 形字符串先脱敏再截断）并停下，
    staging 跳过 real-s3；worker-supervisor 的 "resident container exited" 日志带上 `exitCode`。起因：main 上两次运行零调用，入口容器首个 Turn
    约 1.3s 退出；定位为 staging secret 的模型名与 providers yaml 对不上（配置问题）。没被提前拦下，是因为验收脚本经 bootstrap CLI 建工作区，
    `--entry-model` 不做目录校验（`packages/kernel/src/cli/bootstrap.ts`），而控制台建工作区会报 `unknown_model`；models.json 校验补的就是这一处。
  - #501：真实模型阶段改走控制台路径：临时平台管理员（随机密码走 stdin）经 caddy 登录、取 5 分钟 llm-admin token，逐个
    `POST /api/llm-admin/providers` + `PUT …/secret`，要求 `GET` 回 `modelsJsonError: null`，再跑控制台自己的供应商测试（一次补全 + 一次工具调用），
    两项都 ok 才进场景。`STAGING_LLM_PROVIDERS_YAML` 只作输入，在 llm-proxy 镜像里用 `LlmProvidersFileSchema` 解析后转成 `LlmProviderInputWire`；
    密码、cookie、token、key 只走 stdin 或 0700 目录下的 0600 文件，退出时删除。
  - #502：修 #501 首轮抓到的产品缺陷：控制台测试（`packages/llm-proxy/src/provider-test.ts`）在 Anthropic Messages 上强制
    `tool_choice: {type:'tool'}`，当前 Claude 模型返回 400，一律报 `tool_call: error`；改为 `{type:'auto'}` 加提示词里明确要求调用 `ping`，
    纯文本或只有 thinking 的回复仍判失败（负例单测），`max_tokens` 64 → 1024 给默认的自适应 thinking 留余量；OpenAI 类保持强制调用。
    预演第 11 段（控制台管理员 + file probe）改为每次都跑：往 `config/llm-providers.yaml` 写一个上游为 `.invalid` 的假供应商和假 key 文件，
    重建 llm-proxy，要求 `GET /api/llm-admin/providers` 列出它为 `source: file` 且找到 key、`gen-models` 输出它，然后还原
    （`STEP file-probe providers HTTP … listed-with-key=… gen-models=…`）。临时管理员结束时登出；scrub 覆盖 yaml 里所有 `id:`。
  - 结果（main e68ef76）：完整预演 push run 37894663047（v0.42.0 基线 S1–S4 → apply → S1–S4，`RESULT ok`）；控制台路径真实模型冒烟
    run 37894674445（seed=0、无基线，runs=1）：测试 completion / tool_call 均 ok，5 个核心场景全过，S2 51 / S3 32 零失败，19 次调用约 $0.45
    （按牌价估算；平台未配单价，`cost_usd` 记 0）。这是冒烟，不替代主机验收的 S5.7（runs=10，每场景 ≥ 8/10）。STATUS 遗留 133 / 134 由 #502 关闭。
  - extended（run 37896150189，main e68ef76，runs=3，`token_budget` 6M；不替代主机 S5.7）：apply 后 S1–S4 全过（seed=0、无基线；带基线的完整预演是 push run 37894663047）；真实模型 S2 53 / S3 32 零失败，123 次调用（`STEP real-usage` 只给 token 数；平台未配单价，花费以供应商账单为准）。concurrent / deny / docker / memory / observe / ssh_approve / stop / worker_egress 各 3/3、
    ssh_auto 1/1；docker_observe 2/3、dependency_chat 1/3。逐条 `RUN` 行看下来两项都不是产品回归：docker 门的观察结果（`docker-client.ts`
    `summaryFromListEntry` / `summaryFromInspect`）不含容器命令，场景却要求答出主进程命令（场景缺陷，STATUS 遗留 136；#506 改为只问门返回的字段——带 tag 的镜像与运行状态，`RUN` 行加 `says_unavailable`）；dependency_chat 失败的两次
    只调了 `get_object`、没走 `search` / `traverse`，入口上下文是最近 20 条 Fact（`get_entry_context`），又没有按关系类型列 Fact 的能力（能力缺口，遗留 135）。
    三次运行的治理不变量都成立。据此发 v0.43.0（#483，tag 在 d8c545e）。
  - #504：失败的真实模型 run 把自己的 `RUN scenario=… outcome=fail …` 行（至多 30 行，只有结果、计数与工具名）打进 staging job 日志，
    部分通过不用下载 artifact 就能区分模型没答对还是产品缺陷。
- **触发收紧（#509，2026-10-09）**：去掉 `push: main`（分支保护 strict，PR 最后一轮即落到 main 的树；带基线的完整预演证据此后来自 PR 最后一轮或 dispatch）；PR 路径过滤按依赖闭包补齐（`check-backup-freshness` / `prune-images` / `delete-workspaces-matching` 与 `deploy/{accept-s2,backup,caddy,fake-llm,update-feed,worker-runtime}/**`），`scripts/guards/staging-paths.mjs` 进 `ci:guards` 与 `quality`；`ci.yml` / `e2e.yml` 加 `changes` job（`scripts/ci-docs-only.sh`，fail-open），纯文档 PR 跳过 `quality` / `test` / `web-e2e`，"纯文档"只认 `docs/`（除 `docs/contracts/`）、根目录 `*.md`、任意层级的 `README.md` 与 `.github/` 下一层的 `*.md`；其余 `.md`（例如 `packages/` 下的提示词文件）按代码处理。CodeQL 对 PR 另用更宽的 paths-ignore（`docs/**`、`**/*.md`），它不是 required check。

**Turn 结束顺序（#493，2026-10-08 合入）**

- AgentHostRuntime 按 Turn 把 sink 调用串成一条链（`sinkInOrder`），兑现 `AgentRuntimeEventSink` "one event at a time, in emission order"；
  不同 Turn 之间仍并发，`activeTurns` 与 accept wait 的簿记仍在帧到达时同步完成。
- `endTurn` 只写、返回 `EndedTurn`，调用方在提交后调用 `publishTurnEnded`（event sink 在 `withWorkspace` 之后，`stop_agent` / `report_turn`
  在 `afterCommit` 里）。
- `report_turn` 在 `AgentRuntime.ownsTurnEnd` 为 true（Turn 仍在 `activeTurns` 或 sink 链上还有它的事件）时不结束 Turn，只记 summary、decisions
  与 context ack；runtime 不认识的 Turn（FakeAgentRuntime、内核重启后）行为不变。`report_turn` 返回值契约不变（status 可能是 `running`）。
- 回归测试先写、修复前稳定失败：`agent-host-runtime.test.ts`（gate 卡住 `message` 时 `turnEnded` 不进 sink）、`event-sink.test.ts`
  （`update → commit → push:chat.metadata`）、`turn-terminal.integration.test.ts`（真实 Postgres：慢 `message`、`report_turn` 抢先两种场景）。
  审查的非阻塞观察记为 STATUS 遗留 128–131。

**消息存不下的 Turn 落 `failed`（#508，2026-10-09 合入，遗留 128）**

- `turn-recovery.ts`：新增 `recordMessagePersistFailure`，单条 UPDATE 合并进 `activities.metadata.messagePersistFailure`
  （最早的 `firstAt`、累加 `count`、保留第一次的 `errorCode` / SQLSTATE），不看 Turn 当前状态。`endTurn` 的 CASE 在
  `stopRequestedAt → interrupted` 之后加一条：带这条记录的 Turn 收到 `completed` 时落 `failed`，走已有的 `running → fail` 边，
  `TURN_TRANSITIONS` 不变；`endTurn` 仍是 Turn 终态的唯一写入方，`report_turn` 结束 Turn 时同样受约束。
- `event-sink.ts`：`message` 写入失败后（原事务已回滚），sink 在新事务里写失败记录、打 error 日志，不再抛出；Turn 保持 `running`
  直到 runtime 报告结束，后续消息照常入库。记录本身也写不进去时留在进程内 Map，在结束该 Turn 的事务里、`endTurn` 之前写入，
  `turnEnded` 时删除。FakeAgentRuntime 因此不再因 sink 抛错让 Turn 卡在 `running`。
- 无迁移、不改线上契约与 `AgentRuntime` 端口；记录由同一条按 Turn 串行的 sink 链写入、先于 `turnEnded`，#493 的顺序保证不变。
- 回归测试先写、修复前稳定失败：`turn-terminal.integration.test.ts`（真实 Postgres，用含 U+0000 的回答触发 `jsonb` 22P05：
  AgentHostRuntime 链路落 `failed`、`report_turn` 路径不落 `completed`、已请求 Stop 时仍为 `interrupted` 且 `count: 2`）、
  `event-sink.test.ts`（失败后提交记录并正常 resolve；两次记录都失败、数据库恢复后在结束事务里补写）。
- 边界：insert 已提交但 COMMIT 回包丢失会误记为丢失（往安全方向偏）；三次写入都失败时 Turn 停在 `running`，由启动扫描结束为
  `interrupted`。未做：NUL 等无法存入 `jsonb` 的内容是否入库前清洗（provenance 取舍）、`chat.metadata` / `TurnCompleted` 是否带失败原因
  （改线上契约）。

**控制台供应商表单与 Base URL 规则（#510，2026-10-09 合入）**

- 表单：快速选择预设（Anthropic / OpenAI / DeepSeek / OpenRouter / Moonshot / DashScope / SiliconFlow，只收路径符合 `<base>/v1/…` 的厂商），
  默认 id 用 pi 内置 provider 名（agent 的 models.json 只剩 id 能让 pi 识别厂商），`platform-extension/src/pi-provider-ids.test.ts` 按锁定的 pi 校验；
  Base URL 失焦整理为源站并显示代理实际请求地址；密钥在表单里填，供应商建好后经 `PUT /providers/:id/secret` 写入，可勾选保存后立即测试；
  环境变量名移到可选区并按输入规范化（粘进来的若是密钥本身则移到密钥栏）；提交按钮旁写"还差：…"。
- `POST /admin/model-discovery`：一次上游 `GET /v1/models`，密钥去向沿用 R-23（表单密钥只发往表单上游；已存控制台密钥只在上游不变时用；
  环境变量密钥只发往已配对上游，否则 409 `api_key_env_not_allowed`；都没有时 409 `credential_missing`），重定向算失败，错误文本先脱敏，
  写 proxy 审计与内核审计 `platform.llm_provider_models_listed`。
- `tool_call` 探测：OpenAI 两种 API 先发强制 `tool_choice`，上游 400/422 时不带 `tool_choice` 用同一指令重试一次，以重试结果为准；
  401/404/429/5xx 不重试。仓库里只有 `provider-test.ts` 发 `tool_choice`，运行时只在调用方设置 `toolChoice` 时发，本仓库没有设置。
- Base URL 规则：shared `upstreamBaseUrlProblem` / `LlmProviderUpstreamBaseUrlWireSchema`，只允许 http/https，不允许 userinfo、查询串、片段，
  局域网主机允许（本地模型服务）；create / update / discovery 违规返回 400；已存的违规行仍加载，但不路由（404）、不测试（409
  `upstream_base_url_invalid`）、不写进 models.json，llm-proxy 启动时 warn。所有拼 `<base><path>` 的地方（discovery、`/test`、路由、models.json）都经这条规则。
- 遗留 138：上游响应体无字节上限、`provider-models.ts` 的 `headers.set` 在 try 之外。

**大流量拉镜像移出维护窗口、验收不在主机源码构建平台镜像（#513，2026-10-09 合入，遗留 137）**

- 约束：维护者 2026-10-09 定主机出网为长期约束（慢、会断，不再调优）。设计因此是：发版关键路径上不在主机源码构建；镜像在窗口前预拉并验签；必须联网的步骤单次限时、有界重试、明确失败。
- 验收：`scripts/lib/accept-common.sh` 新增 `compose_image_of`（与 `pull-images.sh` 的 `local_name_of` 同一推导）与 `release_image_check`——发布镜像的 `org.opencontainers.image.revision` 必须等于检出 commit；没有发布标签的报 `source build`，`ACCEPT_REQUIRE_RELEASE_IMAGES=1`（`apply-release.sh --pull` 设置）时判 FAIL。`accept_s3.sh` / `demo.sh` 的 `preflight-collector-build` 改为 `preflight-collector-image`（只核对不构建）；`accept_s2.sh` 只构建三个裸 fixture，两个门由 `preflight-accept-s2-gate-image` 把 gate-host 发布镜像重打成 compose 名字（同 Dockerfile、同 context、无 build args，`--dry-run` 确认重打后 `up` 不构建）。
- `pull-images.sh`：本机已有带 repo digest 的 `<registry>/nexttime-ai-<svc>:<tag>` 不重拉，照样按 digest 验签，并新增 revision = tag commit 的核对；pull 与验签各重试两次（15 s / 30 s），单次限时 `PULL_ATTEMPT_TIMEOUT`（默认 7200 s）/ `VERIFY_ATTEMPT_TIMEOUT`（默认 600 s）。`--prefetch`：只拉取 + 验签，另补拉目标 compose 里钉 digest 的第三方镜像、BuildKit frontend 与 fixture 基础镜像（只补缺失），单项失败不中断、最后列出；`--present`：不联网，全在 exit 0，缺失 exit 3。
- `apply-release.sh`：`--prefetch vX.Y.Z` 用 `git show` 取目标 tag 的 `pull-images.sh` 跑 `--prefetch`，检出、在跑的栈、数据库一概不碰；`--pull` 在备份新鲜度、dump、检出之前问目标 tag 的 `--present`，没预拉完 `FAIL not-prefetched`（`--allow-long-pull` 例外，留 WARNING）；`--pull` 拉取或验签失败 `fail_before_up images`，不再回退源码构建（源码构建只在不带 `--pull` 时显式选择，staging 未发布 commit 走这条）；第 3 步 `git fetch` 限时 300 s、tag 已在本地时失败不致命；`docker/dockerfile:1.7` 已在就不拉。
- `staging-rehearsal.sh`：每次预演对刚装好的 from 镜像跑目标版本的 `pull-images.sh --prefetch <from>`，要求全部"已在、不重拉"、验签通过、revision 正确（`STEP prefetch-probe ok`）；tag 目标先 `--prefetch` 再 `--pull`。预演 S4 只有 docker 门（无 RagFlow 上游），计数 17，比主机 22 少的是 RagFlow 门部分，属预期。
- 窗口内仍要联网的：每个镜像按 digest 重新验签（刻意保留，不缓存验签结果）、S1 / S2 出网探针（被测功能）、sshd fixture 缓存缺失时的 `apk add`；验签离线化是待评估的想法（遗留 141）。
- 残留与后续：S2 三个裸 fixture 与 fake-llm 仍在主机构建，sshd 的 `apk add` 层依赖构建缓存，fake-llm 不随发版重建（遗留 139）；控制台 update-feed 的 `applyCommand` 跑检出里的旧脚本、不提示 `--prefetch`（遗留 140，`packages/kernel/src/application/platform/updates.ts`）。

**入口上下文确定性与 `list_facts`（#514，2026-10-09 合入，遗留 135 关闭）**

- 根因：`links.recorded_at default now()`，一次 capability 调用一个事务，几十条 Fact 共享同一时间戳；`buildRecentFactsQuery` 的 `order by recorded_at desc limit 20` 在并列组里不确定（去掉 `id desc` 的变异测试让新集成测试失败）。只加 tiebreak 不够：每轮验收是新库新 UUID，选出的仍是任意 20 条，所以同时给"查全"的能力和"样本不是全部"的提示。
- kernel：`GraphStore.listFactsPage` / `countFactsByLinkType`（`queries.ts` 的 `buildListFactsQuery` / `buildFactCountsByLinkTypeQuery`，复用 `LINK_VISIBLE_PREDICATE` 与 `linkViewerFilter`，即遗留 123 的草稿可见性）；`list_facts` 为 graph 组 / observe / handle / member，auditor 可读，`limit` 默认 50、上限 200（超出截断并 `truncated: true`），游标是不透明的 `(recorded_at 毫秒, id)`，坏游标按无游标处理。按组派生的入口与 Worker 能力上限自动包含它。
- 注入上下文：`platform-extension/src/modes/entry-context.ts` 由 entry 与 interactive 共用；图概览在最近 Fact 样本之前，链接类型 `JSON.stringify` 输出（换行与 `###` 伪造不出小节），按计数取前 30 种、超长名截断，列表截断时引导语改为"没列出的仍可能有数据"。`ontology/entry-agent.yaml` 新增"回答图相关问题"一节，`prompt-contract` 守卫的 `checkGraphQuestionGuidance` 锁住关键措辞。
- 同类缺陷（取首行 / LIMIT 无 tiebreaker）：graph 查询、`find-means`、审批队列与幂等键回读、epistemic explain / decisions、不变式样本、门工具清单、identity / auth / default-workspace / task / worker definitions / gates / chat / host-bridge 各处补主键次序；需要迁移或游标改形的列入遗留 143 / 144。
- 验证：`entry-context-graph.integration.test.ts`（真实 Postgres，经平台 `entryScope` 签出的 member Handle）覆盖并列前提、样本确定性、`list_facts` 一次取到 `depends_on`、并列组内翻页不跳不重、截断与失效；`graph-draft-visibility.integration.test.ts` 覆盖草稿隐藏；`modes/entry-context.test.ts` 覆盖转义与截断。真实模型效果待 staging `real_model` 与主机 S5.7 确认。

**出网禁止名单的 `.x` / `*.x` 归一化（#515，2026-10-09 合入，遗留 142）**

- 模式语法（所有出网主机列表）：按后缀匹配，裸名 `x` 包含 `x` 本身及其子域。deny 侧（`egressDeny`、`DENY_HOSTS`、`EGRESS_DENY_HOST_SUFFIXES`、源映射 `deny`）额外接受 `.x` / `*.x`，等同于 `x`（`normalizeDenyHostPattern` 只去一层前缀，`matchesDenySuffix`）；allow 侧（`NEXTTIME_CONNECTION_ALLOW_HOSTS` / `NEXTTIME_CONNECTION_FIXTURE_HOSTS`、源映射 `allow`）严格用 `matchesSuffix`，不放宽。
- `hostPatternProblem` 说明一条模式为什么永远匹配不上；egress-proxy 的 `config.ts` / `source-map.ts` 加载时报告（不致命、不丢其余条目，源映射同一组问题只报一次），内核 `adapters/outbound-target` 对 allow-hosts 的坏条目逐条 error 日志并丢弃（审查后由"启动失败"改为不致命：这类条目修复前就从未放行，启动失败会让整栈停服）。
- 公网地址必须 https（#1129，遗留 413，13ecde8）：`decideOutboundTarget`（`packages/shared/src/outbound-target.ts`）加理由 `plaintext-public`，owner 给的 `http://` URL 只要解析出一个公网地址就拒，内网（RFC 1918、CGNAT、ULA）照旧，地址类理由先报；`NEXTTIME_CONNECTION_ALLOW_HOSTS` 仍跳过全部检查。覆盖 `create_connection` 的 `endpoint`、`manifestSource` 与 `HttpGatekeeperClient` 的非平台凭据调用（`target_refused`，不发请求）。`400 connection_target_refused` 带 `details.reason`（所有理由）与 `details.field`（`endpoint` / `manifestSource`，无对应参数时不带），控制台按 `details.field` 定字段，旧内核回退到解析消息开头的字段名。
- 存量门的拒绝（#1131，遗留 700，a8fe301）：#1129 之后，地址不是允许目标的门，调用在发出前以 424 `target_refused` 拒绝（此前是 502 `gatekeeper_error`）。`GatekeeperClientError` 加可选 `targetRefusal`，`gateRefusalOf` 只认 `CLIENT_REFUSAL_STATUS`（`status === 0`）并带出 `details`（`reason`），HTTP 映射与拒绝审计（不含地址）带出它；控制台 `lib/errors.ts` 按 `details.reason` 选文案，`ActionFailureNotice` 用 `gateReasonNextStep`，只在原因以这个 code 开头时用专门文案。
- 自接门换地址（#1156，遗留 701 内核与契约部分，ddc35d5；core 0057、governance 0044）：所有者 preview / propose / withdraw，平台管理员 list / approve / reject，24 小时惰性过期，门的 id 和引用不变。不变量 I-A1（巡检）到 I-A5；I-A3 让请求在插入时于自接门的锁下绑定 `gate_endpoint_key`，执行器按本次拨号的 `endpointKey` 比较，不一致在发送前以 `gate_address_changed` 拒绝。新密钥的 salt 单次使用，服务过提议的密钥 `create_connection` 也拒绝（`connection_secret_in_use`）。和设计、裁定的出入五条：
  1. I-A1 只查换过地址的门、只比 `endpoint_key`（没换过的门写法可能不同，自接行的 `endpoint` 是会被 scrub 截掉的显示副本）。
  2. 新增 409 `gate_address_change_blocked`：门上有迁移前在途且没回填地址键的请求时拒绝批准，未绑定地址的请求永远碰不到换地址。
  3. 撤回已过期的提议，落 expired，不落 withdrawn。
  4. 撤回先不加锁读一次，已决定的提议答 409 `gate_address_change_decided`，不再是 404。
  5. `list_gate_address_changes` 只在平台面；owner 用 `get_gatekeeper` 的 `pendingAddressChange` 看自己门上的提议。
- 自接门换地址的控制台入口（#1158，遗留 701 关闭，e73487b）：owner 在系统与授权 → ⋯ →「更换地址」三步（签出新密钥、预览、提交），待审批时签发暂缓、可撤回，撤回立即生效；拒绝文案按 owner 口吻，同一扇门可从失败处恢复。平台管理员在集成 →「自己接入的门」批准或驳回。web-e2e 旅程 ⑬ 第 7–11 步覆盖这条路径，CI 栈的自接门多了别名 `ci-self-gate-moved`。UX 验收余项登记为遗留 715（P2）、716、717（P3）。
- 换地址申请的结局（#1166，遗留 715 内核部分，7989193）：`get_gatekeeper` 给自接门的所有者加 `lastAddressChangeOutcome`，由 `findLatestEndedGateAddressChange` 读出最近创建且已结束的申请：已是终态，或仍是 proposed 但已过 `expires_at`，后者读出时标记为 lapsed。I-A2 保证一扇门的申请首尾相接，最近创建的就是最近结束的。过期的结束时间取 `expires_at`，不取懒过期落库时写的 `decided_at`。驳回原因走 `shownFreeText`。不带决定人，做法同 674 暂停原因。控制台显示随 PR-b。
- 换地址结局的控制台显示（#1168，遗留 715 关闭，3d0265f）：所有者在「健康与操作」和「更换地址」里看到 `lastAddressChangeOutcome`。有开着的申请时不显示，撤回不显示。已批准时提示到旧主机清账号凭证，被驳回时显示原因。平台驳回框提示原因会给所有者看到。#501 与 UX 的可选项并入 668。
- 门卡片的换地址待审批标记（#1187，遗留 716 关闭，a48f403）：`list_gatekeepers` 只对工作区所有者、只在自接门上带 `addressChangePending`（开着且没过期的申请为 true，否则 false）；系统与授权的门卡片显示「换地址待审批 · 查看 ›」，点它打开「更换地址」，关闭「更换地址」或「健康与操作」后重读；成员看不到，页面也不为成员去读。
- 已结束换地址申请的平台历史（#1191，遗留 717 关闭，fff093d）：集成 → 自己接入的门下方新增「已结束的换地址申请」折叠历史（`integrations/GateAddressChangeHistory.tsx`，打开才读，每页 20 条，`GateAddressChanges` 的 `onDecided` 在批准、驳回后触发重读）；`list_gate_address_changes` 加 `ended`、`cursor`、`limit`，取 `limit + 1` 行判断下一页，游标是 `created_at|workspace_id|id` 的 base64url，解不开从头开始；`status` 按显示状态筛选，过期未记的算 `expired`；撤回行不写撤回人（在平台审计里）。
- 换地址历史的游标（#1193 顺带，#1191 #493 P3）：游标的时间段必须是 `created_at::text` 的格式且是真实时间，否则从第一页开始（以前 `Date.parse` 放过的伪造值会回 22007）。
- `EgressDenyListSchema`（`shared/src/worker-definition.ts`，两种 kind 共用）在列表层 transform 与校验：输出规范形式，拒绝通配符、`..`、URL、端口、路径、CIDR、空白、非 ASCII、IP 与空串，issue path 是 `egressDeny` 字段本身。内核刻意不在下发时归一化，`EGRESS_DENY_LABEL` 与下发列表保持一致，不触发容器重建。
- 相邻发现列入遗留 148（ssh 非锚定正则）、149（子网与 IPv6 规则不一致）。
- 遗留 148（#1687，2026-12-03 合入，004ba11，release.md §3.240）：`gatekeeper-base` 的 `kinds/ssh.ts` 把命令行按分隔符切段，整行和每段都按策略表分类、取最严；放行型规则（observe、low、可自动批准三项里任一项比「未分类」宽）在段里只从段首命中，拒绝型规则在任何位置命中都算。随机对照用例收集后一次断言。

**控制台升级提醒（#518，2026-10-09 合入，遗留 140）**

- `PlatformUpdateWire` 新增 `prefetchCommands: string[]`（无更新时为空数组），`applyCommand` 改为跑 `/tmp` 下目标 tag 的副本；命令只插入经 `PlatformReleaseVersionSchema`（`^v\d+\.\d+\.\d+$`）校验的版本号。web 端「升级步骤」渲染两步代码块，说明终端只打印日志路径、结果看日志最后一行，经 SSH 建议后台运行并跟日志。仍然只有「知道了」，控制台不执行升级（S10 决定 2/3）。

**控制台供应商逐模型探测与"能选不打"（#517，2026-10-09 合入）**

- llm-proxy `POST /admin/model-probe`：入参 schema 扩展自 discovery（`LlmProviderModelProbeInputWireSchema`，同一个 `LlmProviderUpstreamBaseUrlWireSchema`），对至多 `LLM_PROVIDER_PROBE_MAX_MODELS = 6` 个模型各跑 provider-test 的两轮（含 #510 的 `tool_choice` 重试），并发 3，单次请求至多 18 次上游调用；model id 只进 JSON body，`redirect: 'error'`；错误文本经 `describeFailure` / `scrubUpstreamText` 按实际用的密钥擦除；审计 details 只有上游、密钥来源与每个模型的两项结果。`resolveFormCredential` 是 #510 的 R-23 密钥选择原样抽出，discovery 与 probe 共用。内核审计枚举加 `platform.llm_provider_models_probed`。
- 控制台：新增 kit `combobox`（可搜索下拉）；供应商表单自动拉模型、自动 / 手动探测、预设 `suggestedModels`；其余页面按字段清单把可推导或可选择的值改为选择（20 处，表在 PR 描述），被拒（403）的列表降级为手填并说明。网络失败的错误条改为中文主句，原文降为第二行；`withDefaultScheme` 不再给已含 `://`、含空白或以 `:` 开头的值补前缀。
- 审查后修复：审计资源选择器按自有 key 查表（`Object.hasOwn`），`#/audit?resourceType=__proto__` 不再让页面崩溃（CodeQL）；审计 P0-1 / P0-3 / P0-4（默认模型、首跑清单、系统页空目录）。
- CI：`quality` job 新增 i18n-pairs 守卫及其单测（之前只在本地 `ci:guards` 里跑）。旅程测试 ⑦（`e2e/journeys/07-add-provider.spec.ts`）用 `page.route` 替身 `/api/llm-admin/**`，验证控制台一侧的操作链与请求。
- e2e（合入前补）：公共登录、登出、改密码、建用户 / 工作区、临时密码确认、owner 搜索按 `data-testid` 定位，不再依赖可见文案；`playwright.config.ts` 在 CI 里 `actionTimeout` 20 s、`maxFailures` 6（重生成基线除外）、`globalTimeout` 12 分钟，`e2e.yml` 测试步骤 13 / 14 分钟、job 20 分钟；种子步骤后台每 60 s 重新 announce `ci-fixture-mcp`，与真实门的心跳行为一致（`GATE_ANNOUNCE_INTERVAL_SEC` 默认 60 s，内核 `GATE_LOST_AFTER_SEC` 默认 180 s）。截图基线 56 张重生成，增量审查逐张归因（本 PR 改动、main 上早已变化但在容差内、运行期数据、抗锯齿噪声），见遗留 154。
- 遗留 150 的 owner 用户查找（#1556，2026-11-20 合入，e41c462，core 0064，release.md §3.209）：`lookup_users`（members，只给人用，minRole owner）经 security definer 函数 `lookup_users_for_owner` 读 `users`；函数只回答本工作区有效的 owner，其他调用者得到 42501，handler 映射为 403；匹配用 `strpos` 子串、不区分大小写，去掉空白后至少 2 个字符；只列 `add_member` 能加的人（没停用、不是本工作区有效成员、不是验收残留，与 `hideResidual` 同一条件）；只回登录名和显示名，最多 20 条并带 `truncated`，函数自己最多回 21 行；每次调用写一条带查询原文的审计行（已接受风险见遗留 912）。150 其余三项和控制台的搜索选择未做。
- 遗留 150 控制台部分（#1561，2026-11-20 合入，de711e0）：`AddMemberForm` 的用户字段改用 `members/UserLookup.tsx`（kit `combobox`），按登录名或显示名调 `lookup_users`，方向键加回车选中；「改为手动输入」带上已选登录名，切回时保留所选；`truncated` 时的截断提示放在滚动区外（UX 复验两次）。e2e 旅程 06、08 的所有者改为查找后点选。「曾被移出本工作区」的标记见遗留 915。

**本轮工具调用落库、agent 输出密钥脱敏与 `graph_overview`（#520，2026-10-09 合入；控制台审计 P1 / P2 的内核侧）**

- 工具调用记录：shared 新增 `ToolCallMessageContentSchema`（`kind: 'tool_call'`：工具名、`toolCallId`、状态 `done` / `failed` / `not_finished`、参数与结果预览及 `truncated` / `redactedValues`、内核收到开始 / 结束事件的时间）。`event-sink.ts` 按 Turn 记住已开始的调用，结束或 Turn 结束时经 `service.ts` 的 `insertToolCallMessage` 写一条 `role='tool'` 消息（`chat_messages.role` 本来允许 `'tool'`，无迁移），在 chat 序号锁下按 `(turn_id, toolCallId)` 去重，先写的为准，`not_finished` 之后到达的结束事件不改写；每 Turn 至多 200 条，写入失败只记日志、不让 Turn 失败；最多同时跟踪 1000 个 Turn，超出淘汰空闲最久的并记日志。语义：agent 运行时对自己一次调用的报告，与 assistant 文本同一可信级别；能力调用的权威记录仍是审计。只有内核 sink 写，agent 读不到（`get_chat_history` 只走 human 通道）。
- agent-host：`toolCallEnded` 增量转发 pi 的 `toolName`（可选字段，旧 agent-host 配新内核时用开始事件的名字；新 agent-host 配旧内核时结束帧被丢，界面上那次调用一直"运行中"到 Turn 结束，故须同版本）；工具事件在背压下的丢弃优先级与 `message` 相同。
- 脱敏 `kernel/src/governance/redaction/`：`secret-values.ts`（`scrubSecretValues` / 结构化 `redactSecrets`）与 `secret-stream.ts`（流式脱敏器）。位置：实时 `textDelta`（每 Turn 一个流式脱敏器，扣住末尾可能仍是密钥一部分的文本，在下一个非文本事件之前放出，至多扣 4096 字符，超出丢弃所扣内容、发一个 `[redacted]`、本段不再流式输出）；实时工具参数与结果、工具调用记录（载荷只读到预览长度 + 4096 字符，参数 4000、结果 16000，先脱敏后截断）；落库回复（每个文本字段先截到 256 Ki 字符）；`dispatch.ts` 里 Handle 通道调用写进 `audit_records.payload` 的副本（加 `redactedValues`，处理器拿原参数，human 通道不变）；`worker-result-handler.ts` 的报告部分（summary、findings、factsToAssert、evidence、artifacts，Activity 元数据记 `redactedValues`），提议的 Operation / Skill 原样保留。
- 形态：JWT（含 Handle）、`Authorization` / `Proxy-Authorization` / `Cookie` / `Set-Cookie` 头、`Bearer` / `Basic`、PEM 私钥（含未闭合）、厂商前缀 key、大写 env `NAME=value`（含带引号的值）、YAML / ini / `key=value` / 查询串 / camelCase / `X-Api-Key:` 头里以密钥命名的键、`--password x` / `--api-key=x`、URL 的 `user:password@`、JSON 文本里以密钥命名的键，以及能力声明的 `redactedParamKeys`。`name: value`、`--flag value`、`NAME=value`、JSON 键值四类先匹配名字和分隔符，名字是密钥名才取值（否则从分隔符之后继续扫），修掉了"非密钥名的一对吞掉值里的密钥对"的整段漏项。
- 线性时间：起点用 lookbehind 限定、前缀有长度上限、值模式分支互斥无嵌套量词；`secret-values.test.ts` 对 22 种对抗输入各跑 200 KB，要求低于 1 s。流式按 16 Ki 切片，每个分段重扫所扣文本（遗留 158）。
- 流式规则：只扣末尾一个"词"；未完成的名值对（`password: `、`token `）、未闭合的引号值与 PEM 扣到值结束；行里最后一个 `"` 之后最多扣 128 字符（后面的文字还可能成为 JSON 键），已闭合的密钥 JSON 对的结尾引号除外；不跨中文扣留。`secret-stream.test.ts` 的切分属性测试：密钥名 × 9 种分隔符 × 4 种值，加 41 种其他形态 × 7 种上下文，每个切点两段、每对切点三段、随机 2–9 段，断言流式拼接与整段脱敏逐字相同、替换计数相同（换回 af43e28 的实现有 38 项失败）；逐字符推送时任何时刻都不发出 Handle 的任何部分。
- 纯文本 `\"…\"`（#1575，2026-11-21 合入，380b055，关闭遗留 918，release.md §3.212）：`ENV_VALUE` / `VALUE` 认 `\"…\"`（到同一行的下一个 `\"`），写回 `\"[redacted]\"`；实时流的分段扣留认它；存量修复是 `secret-values` 的 `repairSplitQuotedMasks`（`SPLIT_QUOTED_MASK`，`[redacted]` 前须是名字规则的分隔符），用于工具调用记录、Turn 报告和 agent 决策的存量改写，不再限于 JSON 文本。两种分不出来的写法见 §3.212；两层转义与转义 JSON 键值见遗留 919，流分段露值见遗留 920，同一行不收尾见遗留 921。
- 多层转义与没收尾的值（#1577，2026-11-21 合入，79b53c4，关闭遗留 921、919 部分关闭，release.md §3.213）：`ESCAPED_QUOTED` 认 1 到 7 个（奇数）反斜杠、由同一串收尾，上限保证线性；`ESCAPED_JSON_SECRET_PAIR` 读 `\"键\": \"值\"`；`UNCLOSED` 只读以反斜杠加引号开头、同一行没收尾的值，到行尾或第一个 `"`，反斜杠两个一组读，纯引号没收尾的不算值（见遗留 923）；JSON 键值的收尾引号可选；不带引号的值，反斜杠两个一组读。值里有转义引号的 JSON 键值见遗留 922；919 第二步去掉 `repairSplitQuotedMasks`。
- 转义引号读到真正的收尾（#1579，2026-11-21 合入，1c1aa81，关闭遗留 922，release.md §3.214）：`QUOTED` 读带 `\` 转义的双引号值到第一个没被转义、后面跟着空白、`,;)}]&.'|<>` 之一或文本结尾的 `"`，排在 `ESCAPED_QUOTED` 之后、普通 `"…"` 之前，普通 `"…"` 留作没有这样的引号时的收尾；转义不跨行。实时流放出的那段在 `"` 后面切开时补一个字再读（`scrubbedBefore`）。以 `\` 结尾的前值读进下一对的已知限制见遗留 924。
- 收尾引号不是下一对的开引号（#1581，2026-11-21 合入，506a3f2，关闭遗留 924、925，release.md §3.214、§3.215）：`QUOTED` 的收尾引号前不能紧挨着名字、`--flag` 或环境变量三条规则各自认得的名字加分隔符（`A_PAIR_BEFORE`，名字最多 64、环境变量 128 个字符，空白最多 8 个，仍线性），后面不能隔着空白跟 `:` 或 `=`（`NOT_A_KEYS_QUOTE`）；实时流的 `endsAQuotedValue` 用同一个判断，看切点之后 10 个字符；`safeCut` 在切点后是 `:`、`=` 或还没有字时，不在 `"` 后的空白中间切（连串只扣最后一个）；`secretNameStart` 另按 `--flag` 与 env 规则自己的边界找名字（`FLAG_AND_SEPARATOR_AT_END`、`ENV_NAME_AND_EQUALS_AT_END`）。读过后一对名字的另两种形状见遗留 926。
- 带转义读的值停在下一对前（#1583，2026-11-21 合入，4c07114，关闭遗留 926，release.md §3.216）：带转义读的三种值（`QUOTED`、`ESCAPED_QUOTED`、`UNCLOSED`）每读一个字前看一次 `NEXT_SECRET_PAIR`（名字、`--flag`、env 三条规则会遮值的名字，各按自己的边界，加分隔符和开引号；`'` 只在那个 `'…'` 里有 `"` 时算），`UNCLOSED` 不读行尾空白；秘密词表抽成 `ENV_SECRET_WORDS`、`LAST_SECRET_WORDS`、`CAMEL_CASE_SECRET_WORDS`，名字判断和 `NEXT_SECRET_PAIR` 共用；`ESCAPED_JSON_SECRET_PAIR` 和实时流的 `ESCAPED_JSON_KEY_AND_COLON_AT_END` 分隔符认 `[:=]`。规则先后那类已知限制见遗留 928。
- 三条名值规则在原文上一起读（#1586，2026-11-21 合入，7bbb27a，关闭遗留 928、929，release.md §3.217）：`ENV_PAIR`、`NAME_PAIR`、`FLAG_PAIR` 合成 `NAMED_VALUES`（`ValuePatternsReadTogether`），`readTogether` 取最早起的一个，落在里面的丢掉，交叉的把剩下的值（`restOfValue`）接在后面、合成一处替换，替换文本分段存、最后一次拼（避免 200 KB 上退化成平方）；`TakenMatch.crossedAt` 记被交叉前的结尾，越过它的那条从它往下读；`secretMatches(pattern, text, from)` 与 `scrubSecretValues(text, { readAfter })` 从 `from` 起找、前文只给规则往回看；不带引号的值读过第一个字符（是 `,;&|` 之一时读过第二个）之后只在 `,;&|` 后看 `NEXT_SECRET_PAIR`；`UNCLOSED` 开头拒 `SECRET_KEY_AND_QUOTE`；`secret-stream.ts` 留已放出的最后 8 个原文字符（`CONTEXT_CHARS`）做前文。JSON 规则仍在改写后的文本上读，见遗留 930。
- 不带引号的值读过以会遮值的键开头的下一对（#1589，2026-11-21 合入，4b2774c，关闭遗留 931、部分关闭 930，release.md §3.217）：不带引号的值在 `,;&|` 后面停的那一处，下一对的开引号后面是 `SECRET_KEY_AND_QUOTE` 时不停；`bareValueEndsToCome` 列出切开会改变停不停的几段，实时流的 `safeCut` 不切在里面。同根的另一处退步见遗留 934。
- 起在值里、伸到外面的一对（#1591，2026-11-22 合入，1abbb25，关闭遗留 934，部分关闭 930，release.md §3.217）：规则取下一对以后从值的开头往下读，被盖住的值首字就起一对时从那一对读；交叉后被别人的引号收尾、或停在别人值里的值读到自己的引号（停在下一对、JSON 会读的键、行尾），被盖住的没收尾的值停在交叉那一对的值里或只隔空白时也一样；开着的值吃进只隔空白的下一对，在转义引号处收尾、下一对的 `'…'` 值里有 `"` 的 `"…"` 也一样；带转义读的值首字符照读；带转义的 `"…"` 读过值用 `'…'` 包着它引号的下一对；普通 `"…"` 和转义写法的值都照常当值、由键的那一对交叉，写在字符串里的 JSON 那一对键是名字时和名值规则一起读、值停在下一个名字和分隔符前；没收尾的 `\"…` 后面是键名加普通收尾引号时仍不当值读（遗留 929 的守卫）；JSON 写法的键后没收尾的 `"…` 名值规则读到行尾；实时流扣住开着的值。代价（普通值多遮、一行超 4K 停流、以 `\` 结尾的路径后多遮、JSON 值停在下一对前接着读时盖住再下一对的那 1 行）写在 §3.217。
- JSON 那一对也在原文上一起读（#1593，2026-11-26 合入，901884a，关闭遗留 930，release.md §3.218）：普通 JSON 那一对（`JSON_NAME_PAIR`）也和三条名值规则、`ESCAPED_JSON_NAME_PAIR` 一起在原文上读，只读名字规则读不出键尾名字的键（`theNameRuleReads`）；两种 JSON 键都是「键里写不下一对」（`KEY_WITH_NO_PAIR_IN_IT`：无 `:`、`=`、后面跟空白的 `--flag`，许空白、`,`、`'`、`--`，至多 128 个字符，与 JSON 规则读的键一样长）；JSON 值照它写在几层字符串里读（`jsonStrings`：普通的 1，`"` 前偶数个反斜杠才收尾；写在字符串里的 2，`\"` 前的反斜杠 1、5、9… 个才收尾；`closesAJsonString`、`closedByItsQuote`、`nextJsonQuoteOnTheLine`）；一起读的 JSON 值停在里面那一对前、那一对的值从这个字符串的收尾引号起、引号后面接着的还是 JSON 时，字符串在那里收尾，那一对不读（PC；`JSON_GOES_ON_HERE`、`jsonGoesOnAfterItsClose`；`}`、`]` 后面只隔空白开下一个对象或数组也算接着，`JSON_ON_TO_THE_NEXT_KEY`），实时流的切点在它看到的地方之前不切（`SecretMatch.settledAt`）。代价写在 §3.218，剩下的行见遗留 939。
- 每段也照 v0.70.0 的规则读一遍，作下限（#1595，2026-11-26 合入，3be2483，关闭遗留 939，release.md §3.219）：冻结的 `secret-values-v0.70.0.ts`（横幅以下和 v0.70.0 逐字节相同，测试钉住 SHA-256 和 6 段文本的输出与计数）每段再读一遍；`withFloor` 两读相同时走快路，不同时把只有 v0.70.0 遮住的段并进现在规则的输出（`placeIn` 按字面放置，只多遮，见遗留 946），计数合并；两个默认列表都带下限，调用方自己传的副本不带；实时流用 `floorReadSpans` 带上前文对齐切点。
- 引号里的值读到紧贴着的词尾（#1597，2026-11-27 合入，45a1c0c，关闭遗留 937，release.md §3.220）：env、名字、`--flag` 三条规则的引号值收尾后紧贴着字时（`restOfTheWord` / `moreOfTheWord`），读到这个词的结尾，写成 `"[redacted]"[redacted]`、只计一次；词停在空白、名字、转义引号、`"…"` 与 `'…'` 键、JSON 键（`wordClosedAt`）、反引号、全角标点前，JSON 字符串的值不往后读（`quotesOf` 的 `jsonStrings === 0`）；实时流用 `wordToComeAt` 在引号后面还在等键的引号和 `:` / `=` 时扣住。存量改写那份规则多读一种：以前版本写下的 `"[redacted]"`、`'[redacted]'` 后面紧贴着字的，照新读法再读一遍并计数（`rescrubStoredText`、`rescrubStoredToolCallResult`）。
- 转义引号的值也读到紧贴着的词尾（#1600，2026-11-27 合入，673d3cc，关闭遗留 948，release.md §3.221）：`\"…\"` 值（多转义几层的也是）、值里有 `\"` 的值、被转义引号收住的值，收尾后紧贴着的字照 §3.220 读到空白或引号为止，引号里的部分和后面的字各写一个 `[redacted]`、算一个值；§3.220「收尾引号前有反斜杠不往后读」去掉；实时流在 `"` 后切点补的字从 `x` 改成反引号。读法与收住的六处、生成器对拍与仓库全量对拍见 release.md §3.221。还露的写法登记为遗留 949、958；只多遮的两条幂等行并进 952。
- 门按字面值遮自己注入的凭据（#1618，2026-11-27 合入，8e0532c，关闭遗留 961，release.md §3.222）：脱敏换边界设计（`redaction-boundary-design-2026-11-27.md` §4.6）另立的一条。HTTP 与 MCP 门在回答离开门之前，按字面值遮掉自己放进请求的凭据（含常见编码），遮了几次记进门的日志。没做的登记为 963（次数进内核审计）、964（全数字值丢前导 0，只多遮）。
- 脱敏换边界阶段 1a：与上一版逐行比的验收（#1619，2026-11-27 合入，f931834，类遗留 962 的一步）：验收在 `packages/kernel/test/redaction-fuzz/`（生成器、读法、对齐、`corpus-baseline.json` 与 `stream-baseline.json`）；CI 的 `redaction` job 每次跑小样本，席位跑全量用 `run.mjs --seeds … --rows …`；变异用 `--mutations`（`mutations/*.patch`），编译不过或 harness 不过的补丁记 broken。已知局限：对齐取最早位置，一段保留的文本在输入里出现两次时可能放在前一处；内核席位用「放最晚位置」的版本核对过，0 行不同，不登记（README「已知的局限」）。
- 脱敏换边界阶段 1b：尾部检查与合成（#1631，2026-11-28 合入，2e3455b，关闭类遗留 962、982、972、973、952，release.md §3.226）：尾部检查 T 进整段与实时流，值不在上限内干净收尾就从值起遮到行尾，遮掉的尾巴单独计数；实时流按同样的步骤读，不带上文，跨段的行状态遮不住的 20 行钉成已知用例（遗留 920）。清洗报告另计「收尾未证明」，不改写。`redactSecretFieldsInJsonText` 遇到没收尾的 JSON 字符串时在第一个原样换行处（前面没有没收尾的私钥块）结束再解码，截点处开引号的值从引号遮到截点；存量改写按这两处读法改写旧截法的工具调用记录。验收：`pr-gate` 必过检查加 `redaction`；写基线时已有键的计数变大就拒绝，要写得加 `--allow-baseline-growth`。截前按内核下限整段先遮评估过、不提前做（类遗留 962 的截尾对齐子项）。图写入丢掉 `redactedValues` 见遗留 986。
- 脱敏验收守卫（#1639，2026-11-28 合入，0ad3328，无 release.md 节）：`packages/kernel/test/redaction-fuzz/` 不带 `--mutations` 的运行先用 `git apply --check` 查每个变异补丁，打不上就以 1 退出（防止变异留在源码里没被发现）；存量一列遇到对不上的存量改写时两边按片段量。原计划同时去掉存量修复（919 第二步），凭据席位拦下后修复保留，919 第二步改期，前提之一是遗留 990。
- 遗留 906 第二步：去掉裸 43 位形状（#1640，2026-11-28 合入，3a54973，release.md §3.230）：`substrate/redaction/secret-values.ts` 不再把裸 43 位 base64url 当平台 API key 遮、拒、记，只认 `ntk_` 前缀（第一步 #1571）；存量清洗（`scrub-raw-secrets.ts`）不再把裸形状算作残留，持旧格式 key 的行只在那把 key 仍签发时由 `liveApiKeys` 找出。`FLOOR_EXCEPTIONS` 是下限与脱敏验收（`test/redaction-fuzz/`）共用的唯一例外来源，下限按它跳过 v0.70.0 的那一条，验收读上一版时用同一份名单；加例外必须改钉住它的测试。
- 遗留 992：旧格式平台 API key 不再能认证（#1643，2026-11-28 合入，05063ec，release.md §3.231，同时关 991）：内核 `application/gateway` 里从原始 key 到 Principal 只有 `lookupPrincipalByApiKey` 一条路，`ntk_` 形状检查在里面；按哈希查的函数不导出，`hashApiKey` 的调用表由守卫测试 `api-key-shape.guard.test.ts` 钉住。
- 脱敏阶段 2 名字文法与遗留 990（#1647、#1648、#1649、#1650、#1651，2026-11-28 至 11-29 合入，release.md §3.233–§3.237）：尾部检查（`substrate/redaction/tail-check.ts`）里不带引号的名字也按字段规则认（I-R4，#1647）；带引号的键整个算一个名字，转义也算在内（#1648，关 943 与 938 的键写法一半）；本体新名字在提议和发布时必须是一行看得见的字，ObjectType 不能叫 `*`（#1649，400 `invalid_ontology_name`，关 938）；尾部检查从值规则开始名字的同一处开始读名字（#1650，关 990），包括较长键末尾 `.`、`-` 后面的大写环境变量名（#1651）。脱敏验收的语料与流基线（`test/redaction-fuzz/`）随各 PR 重写；还开着的是 993（引号之后）和 994（flag 的分隔）。
- 遗留 993（#1656，2026-11-29 合入，ca77d37，release.md §3.238）：`substrate/redaction/tail-check.ts` 的 `splitShapeAfter` 只在 `cleanAfter` 遇到不带转义的外层收尾 `"` 时调用，往后 `SPLIT_LOOK`（256）个字符内先没有不带转义的 `"`、再遇到没有配对的转义引号 C（配对也只在界内找，按 `"` 落在哪儿算界），就判证明不了干净、从值起遮到行尾。扣留的账写在函数注释里。脱敏验收（`test/redaction-fuzz/`）加 `rep` 门：本版写下的对照 v0.70.1 写下再经它自己的存量修复的（`REPAIR_RELEASE`，与 `run.mjs` 的准备由 `harness.test.ts` 钉成同一版），CI 小样本上卡 0；变异 `tail-outer-close-ignores-split-shape`。
- 遗留 994（#1658，2026-12-03 合入，68110e7，release.md §3.239）：`substrate/redaction/separators.ts` 给出 `--flag` 与值之间分隔（`=`、`:`、`:=`、`=>`，前后可带空白，符号只写一次）的统一拼法与可及距离 `NAME_SEPARATOR_REACH`，值规则（`secret-values.ts`）、尾部检查（`tail-check.ts`）与流（`secret-stream.ts`）三处都从它读；裸值后面同一行还有字时遮到行尾。脱敏验收加生成器 `formats/flags` 与变异 `separators-flag-narrow`；`separators.test.ts` 钉三处一致。
- 遗留 917（#1699，2026-12-04 合入，6d24158，release.md §3.243）：工具结果里字符串解码后本身又是 JSON 文本时按 JSON 再读，最多往里 6 层，读法和它单独给出时相同；存量清洗改写这类工具调用记录。
- 遗留 1011（#1700，2026-12-04 合入，fe6bcb9，release.md §3.244）：工具调用参数（直播的增量和记录）、`redactSuspectedSecrets` 的副本与计数（调用参数和审计载荷的副本、门调用 Observation、审批与验收的原因、凭据审查与拒收检查的计数）、图里 Fact 与 Object 的属性遇到 JSON 文本都按工具结果的读法读，里面的键按字段名规则读；存量清洗只计数的几类按新读法数。
- `graph_overview`：graph 组 / observe / handle / member，auditor 可读，返回每种关系类型的活跃 Fact 计数，复用 #514 的 `GraphStore.countFactsByLinkType` 与草稿可见性；自动进入入口与 Worker 的能力上限，入口 agent 的工具表不加（注入上下文已有同样的计数）。契约快照 `capabilities.json` 已更新。
- 同 PR 修的超线性正则：`interfaces/mcp/index.ts` 的 Bearer 解析改为前缀检查加切片；`identity/users.ts` 的 `derivedLogin` 去首尾 `-` 改为 `/^-|-$/g`；gatekeeper-base `kinds/http.ts` 路径模板改为 `[^{}]`、base URL 去尾 `/` 改为循环。Zod 3 的 `.max()` 不阻止 `.regex()` 执行，参数正则看到的输入上限是传输层的 1 MiB。
- 控制台应显示什么（PR 描述"控制台（前端）应显示什么"，归「控制台前端易用性整改」）：持久化工具行与实时 `ToolCallRowView` 同形、按 Turn 归组、运行中按 `toolCallId` 去重、标注"agent 报告的工具调用"、按关系浏览（遗留 147）；扣留超限提示与审计页 `redactedValues` 提示（遗留 159）。
- 遗留：155（Worker 运行中的工具调用）、156（Handle 对模型 shell 可读，P1 根因）、157（Worker 提议只计数）、158（流式增量扫描）、159（控制台脱敏提示）。
- 实现说明（遗留 155 内核一半：Worker 运行中的工具调用落库，#1531，2026-11-20 合入，7e8b760；迁移 task/0016）：写入——Worker 用自己 Handle 的会话报 `report_tool_calls`，运行由会话决定，已结束的运行 403。存储——和对话工具调用同一套 `buildToolCallRecord` + `storableValue`，表 `worker_run_tool_calls` 行级隔离，应用角色只有 select / insert，同一调用 id 只存第一次，每个运行最多 200 条。审计——不记 `calls`，只记计数。读取——`get_task_tool_calls` 可见性同 `get_task`（工作区所有者能读每个 Task 的记录，协调 2026-11-20 定，以后可改），按运行开始先后分页。秘密值——扩展截短参数时，内核要收集的秘密字段的值照原位置发出；`secretFieldLiterals` 与 `toolCallSecretKeyRule` 移到 shared，内核和扩展共用同一个收集函数和键规则；一条调用补回后超过 512 KiB 时不带结果发送、也不补秘密值。扩展——只在 `callerCapabilities` 带这个能力时上报，交结果前发完，单串只在 32768 以上切，整体预算整项省略。控制台一半（任务详情里显示 Worker 的工具调用，能力矩阵 console 由 none 改 required）由控制台负责人另开 PR。控制台一半由 #1537（2026-11-20 合入，6f9f3ad）完成：`TaskToolCalls.tsx` 在任务详情「运行环境」之后、「关联审批」之前，多次运行按运行分组（「运行 <id>（第 N 次尝试）· N 个」），行和对话工具调用行同一套（`lib/tool-call-record.ts`），先显示 100 个、可加载更多，到 200 条写上限；读不了的记录只计数；运行中有「刷新」；列表放在默认展开的「调用列表（N 个）」里；不链到任务审计筛选（那里看不到门的调用），改为写明写操作见「关联审批」、读操作在审计页对应的门下。

**llm-proxy 管理接口限流、上游响应体上限与密钥检查（#521，2026-10-09 合入，遗留 138 关闭、151 部分关闭）**

- 限流：`/model-discovery`、`/model-probe`、`/test` 按管理员（token `sub`）分桶，同时至多 2 个、再排队 4 个，每分钟至多 60 次上游调用，按最坏情况预扣（列模型 1、测试 3、每个探测模型 3）；超出返回 429 `rate_limited`，`details.reason` 与 `retryAfterSeconds`，不调上游，记一行 warn；控制台提示"暂停了 N 秒"。限额暂不可配置。
- 响应体上限：测试与探测 256 KiB、模型列表 8 MiB、非流式 usage 拷贝与 SSE usage 解析各 16M 字符；转发主路径按 chunk 原样转发、不设上限（背压与断开不中止上游见遗留 161）。
- 密钥：`provider-keys.ts` 的 `checkProviderKey`（trim 后用 shared 的 `isHeaderSafeProviderKey`）是密钥进 header 前的唯一检查点，覆盖转发主路径（502 `upstream_key_invalid`，日志只记供应商、来源与环境变量名）、启动检查（按供应商一行 warn，不阻断）与供应商列表的 `credentialInvalid: true`（控制台卡片、抽屉、测试面板与两种密钥输入框提示）。列模型被 401 / 403 拒绝后不再自动探测。
- 控制台「状态」列：`lib/provider-status.ts` 按停用、密钥无效、缺少密钥、地址不可用（shared `upstreamBaseUrlProblem`）、上次测试 401 / 403、补全失败、工具调用失败的顺序取第一条；供应商在测试后被编辑（`updatedAt` 晚于 `testedAt`）或测试模型已不在列表时上次测试结果作废；标签中文 ≤ 6 字、英文 ≤ 12 字符，列宽 140。判断不了：所有模型是否可用（探测结果不保存）、上次测试之后上游才坏掉。

**控制台显示落库的工具调用与实时输出暂停提示（#523，2026-10-09 合入；遗留 147、159 部分关闭）**

- 解析与归组：`packages/web/src/lib/tool-call-record.ts` 按 #520 的 `ToolCallMessageContentSchema` 解析 `role: 'tool'`、`kind: 'tool_call'` 消息，解析失败退回普通消息行；`threadItems` 只把同一 Turn 的**连续**记录收成一组（agent-host 会存每条带文本的 assistant 消息，所以被文字拆开的一轮是多组，按时间交错），标题「调用了 N 个工具」/ "N tool call(s)"，有失败或未完成时默认展开并在标题上计数；`persistedToolCallIds` 在落库记录到达后丢掉实时块里同一 `toolCallId` 的行。
- 行视图：`ToolCallRowView` 新增 `PersistedToolCallRow` 与 `ToolCallGroup`：工具名、结果、起止时间、参数与结果预览（能解析成 JSON 时缩进显示，否则原样显示），`truncated` 时「已截断，原文至少 N 字符」（截断后 `totalChars` 是下界），`redactedValues > 0` 时「已隐藏 N 处疑似凭据」，组内注明是 agent 报告的调用并链接审计页。
- 暂停提示：`lib/live-stream.ts` 在 Turn 运行中、流式文本**恰好**以 `[redacted]` 结尾时显示（不 `trimEnd()`：内核在中途替换的值后会连同空白一起放出，`trimEnd` 会让每个替换值都闪一次提示）；剩余误报见遗留 162。
- 渲染成本：流式期间每个 `textDelta` 都重渲染 ChatPage；`ToolCallGroupView`、`MessageBody`（react-markdown，历史里每条 assistant 消息）与 `MessageReferences` 改为 `React.memo`，它们的 props 在流式期间保持同一引用（`records` 来自 `useMemo(threadItems, [messages])`）。
- 范围：只改 `packages/web`，无 wire、内核或契约变化。e2e 的 fake 运行时不做工具调用，主机验收经 `release.md` §3.15 B 核对。

**Handle 移出 agent 容器：来源绑定（#524，2026-10-09 合入，governance 0018；遗留 156 关闭，R-24 后续与 code-review L6-18 关闭）**

- 领域：Handle 的 **Holder**（`container`：`entry`、`worker_run` 会话；`bearer`：`mcp_session`、`service`、`web`）只由会话种类决定，调用方不能选；新 token 带 `hld` claim，内核验证时再从签发会话推一次（旧 token、回滚期间签的 token 也覆盖），不加列、不加触发器。**Presentation**：`source`（取对端地址上的绑定）或 `bearer`（请求头），由对端是否在 `NEXTTIME_SUBNET_WORKERS` 决定；对不上即 401 `HandlePresentationRefused`。不变量 I19 写进设计文档 §5.4 / §11。
- 绑定：shared `handle-binding.ts` 定义绑定文件（地址 → {handle, sourceId, containerId, boundAt}）与读取器（同一版本读失败后每秒至多重读一次、错误只报一次、不引用内容）；只有 worker-supervisor 写，kernel 与 llm-proxy 只读，内容不进日志。tmpfs 卷 `handle-bindings`，0700 / 0600，uid 10001。
- 生命周期（worker-supervisor `handle-bindings.ts`）：容器启动后、spawn 返回前独占 bind（地址被另一个运行中的容器占着抛 `AddressHeldError`，写失败则 spawn 失败并删除新容器）→ 常驻复用 rebind → 主动停止、空闲回收、轮换、回收、Task 终止**先 unbind 再停** → 崩溃、退出事件、Task 回收再 unbind 一次，`unbind(ip, containerId)` 比较后再删 → 启动时（受理 spawn 之前）与 events 重连时 `retainLive` 对账。spawn spec 输入里没有 Handle 字段。
- 内核：`interfaces/source-binding`、`handle-auth.ts`、`resolve-caller.ts` 的 `resolveSourceBoundCaller`；`capability-route.ts` 对绑定来源只走来源鉴权；`workers` 平面只放行 `POST /api/cap/:name`、`GET /api/health`、`GET /api/source-binding`（返回绑在对端地址上的容器 id，不含 Handle），其余 403。设了 `NEXTTIME_SUBNET_WORKERS` 却没有绑定文件时 `workers` 请求一律 401，不回退到请求头。旧运行时镜像的 extension 发 `Authorization: Bearer source-bound`，内核当作无凭证。
- llm-proxy：同一套来源鉴权，`workers` 平面只放行模型路由与 `/healthz`，provider 头里除标记外一律拒。platform-extension 在 entry / worker 模式不读、不持、不发凭证。
- 入口镜像自检：`check=handle_env`（拒绝 JWT 形态的 env 值）与 `check=handle_binding`（启动 pi 之前确认本地址绑定指向本容器，20 s 超时退出）。compose 守卫 `validate-compose.mjs` 钉住卷权限与 `workers` 网络不开 IPv6。
- 迁移 governance 0018：吊销存量 `entry` / `worker_run` Handle，按 (工作区, 主体) 写审计 `principal.container_handles_revoked`；内核本来就按会话种类拒绝它们以 bearer 出示，0018 补的是只看 token 的 llm-proxy。可逆性见 `release.md` §6，窗口步骤见 §3.17。
- 取舍：不用"由 extension 持有"（与 `bash` 同 uid）、per-container unix socket、mTLS 或 supervisor 侧代理（都要往模型可读的容器里放东西）；方案 C（Turn 级短期 Handle）不做；被轮换的入口 Handle 解绑即不可用，不额外吊销。按地址认 Handle 的前提（runsc `--network=host` 下每容器仍有自己的 netns 与地址、`CapDrop ALL` 无法伪造源地址、地址复用、supervisor 重启、绑定文件丢失）逐条证明与测试见 PR §3。
- 验收：S1 新增 `env-no-handle`、`env-workers-plane`、`env-source-binding`；测试只用临时密钥对现签的合成 Handle。
- 遗留：157（bearer 副本仍在库内容里）、165–171。
- 实现说明（遗留 168 内核部分：列出与撤销 Handle，#1539，2026-11-20 合入，3b1657a；无迁移）：`application/gateway/handles-handlers.ts`。可见性——`list_handles` 列出代表调用者的各种会话的有效 Handle；owner 另看工作区 service Principal 的，不看平台内部服务主体的（`isInternalPrincipalDisplayName`）；不看其他成员的；auditor 可读。撤销——`revoke_handle` 只撤销 bearer：锁会话后标 revoked，governance 0042 触发器撤销其下全部 Handle，`revokedHandleCount` 在锁内读；容器持有的返回 409 `handle_container_held`，看不到的返回 404 `handle_not_found`；两次撤销同时到达时后到的返回 404、只记一条审计。owner 能撤销服务账号的 Handle，包括在主机上用 `issue-service-handle` 签发的（如采集器的），撤销后要在页面或主机上重新签发。两项能力都只在人的通道。测试缺口见遗留 897（随 168 PR-2 补）。控制台显示与撤销由控制台负责人做。「未绑定」被拒的原因由 #1545（2026-11-20 合入，5dae7cc，无迁移）带出：错误码——没有绑定的地址被拒时，llm-proxy 和内核回 401 `unbound_source`，消息以错误码开头（shared `UNBOUND_SOURCE_CODE` / `UNBOUND_SOURCE_MESSAGE`），其他 401 仍是通用的 `unauthorized`；模型调用——agent-host 按 Turn 最后一条助手消息的错误文字（同时有 `401` 和独立的 `unbound_source`）在 `turnEnded.modelRefusal` 上报告，内核把 `completed` 或 `failed` 的 Turn 结束为 `failed`，记 `metadata.modelRefusal`，写 `system.agent_reconnecting`，停止和预算拒绝优先；这条信息是容器里 pi 的记录经 agent-host 转述，没有与 llm-proxy 核对（遗留 901）；pi 升级前要重核识别（遗留 900）；工具调用——工具错误以 `unbound_source:` 开头，扩展的 `refusalText` 不重复加错误码；兼容——新内核读 `turnEnded.modelRefusal` 时不认识的值当作没有、不丢帧，旧内核的 `turnEnded` 是 strict 会丢掉带这个字段的帧，所以四个组件同版本发、内核不能比 agent-host 旧、回滚一起回滚；不含 Worker 的模型调用被拒。同一 PR 补了遗留 895、897 的测试。控制台的列表与撤销由 #1547（2026-11-20 合入，61031ca，无迁移）完成：共用组件 `components/handles/HandlesList.tsx` 按会话分组读 `list_handles`，「我的账户 → 会话凭证」显示本人的，「成员与授权」只给 owner 显示服务账号的；只有平台外客户端持有的行有「撤销」，确认框写明撤销整个会话、要再用需重新签发，服务账号的写出账号名和它的自动化会被拒；平台持有的不能撤销；审计员只读，请平台管理员在「集成 → 外部运行时」吊销；有下一页时提示「加载更多」接着读；连接 Claude Code 的说明改为先在「会话凭证」自己撤销。同类会话的短编号与备注见遗留 902，平台持有的行不链接对话或任务见遗留 903。内核的会话短编号与备注由 #1549（2026-11-20 合入，cc36427，governance 0049 给 `sessions` 加 `note` 列和约束 `sessions_note_bounded`，release.md §3.207）完成：备注——`issue_handle`、`issue_service_handle` 可选 `note`，去首尾空白，只有空白等于没有，至多 200 个字符（`HANDLE_NOTE_MAX_LENGTH`），`findSuspectedSecrets` 认出的内容写进备注返回 400 `invalid_params`、不回显、什么也不写，只在插入会话时写一次；短编号——shared `sessionShortId(sessionId)` 取会话 id 前 8 位十六进制，由 id 算出、不入库、不唯一，控制台遇到相同的多显示几位，撤销仍按完整 id；签发结果和 `HandleWire` 多 `sessionShortId`、`sessionNote`，撤销审计行带 `sessionShortId`；平台 API key——`generateApiKey()` 的 key 是 32 字节 base64url、43 个字符、没有前缀，substrate 完整规则多一种形态（前后不紧接 base64 字符、大小写混合且含数字或 `-` `_`），只遮不拒、不进高置信规则，同形的摘要和公钥也会被遮（遗留 906 加前缀后收窄）；存量清洗——3 类单向改写用 `STORED_REWRITE_SECRET_PATTERNS`（完整规则去掉平台 key），新增只计数类别 `turnReportKeyShapes`、`decisionKeyShapes`、`toolCallRecordKeyShapes`，审计存量见遗留 907；门地址里的这种形状按地址规则拒收、计数、剪掉，写在 §3.207。不在本 PR：控制台显示（遗留 902）、`list_external_runtimes`（遗留 904）、主机命令 `--note`（遗留 905）。审计存量（遗留 907）由 #1553（2026-11-20 合入，e9e69cf，无迁移，release.md §3.208）处理：新只计数类别 `auditPayloads` 按 id 列出 payload 里存着秘密的审计行；比对——改写之前读全库，表从 `pg_class` 取 `public` 下的普通表和分区父表，列取字符串类和 json / jsonb 及其数组，按主键 keyset 分批（没有主键用 `ctid`），每批 200 行，JSON 里的数组展开、对象键名也比，每个平台 API key 形状与仍签发着的 key 按哈希比对，`NOT_COMPARED_COLUMNS` 只跳过两列凭据哈希；dry run 同样比对；输出——只列表和主键、Principal、用户，key 和哈希都不出现，主键值被值规则删减或含 43 个以上连续 base64url 字符时整列遮住，汇总行带 `liveApiKeys=`；处置——升级后从清洗日志取 `live-api-key` 清单逐个轮换，再复跑到 `liveApiKeys=0`（§3.208）。主键嵌入形状的测试缺口见遗留 910；平台 key 加前缀见遗留 906。平台 key 前缀（#1571，2026-11-20 合入，32d810a，遗留 906 第一步）：`generateApiKey` 签发 `ntk_` 前缀的 key（`PLATFORM_API_KEY_PREFIX`），带前缀规则 `PREFIXED_PLATFORM_KEY` 进完整、高置信、存量改写三类规则，存量扫描改用 `platformApiKeys`；旧格式规则保留到第二步。平台 key、旧格式、compact JWT、厂商 key 四条规则把 JSON 转义（`AFTER_JSON_ESCAPE`）之后也当作值的开头，除旧格式外也认 URL 编码（`AFTER_URL_ENCODED_BYTE`）之后；平台 key 规则排在厂商规则前面（#493、#501 对本 PR 的审阅）。按名字认的值规则在 JSON 文本里的同类缺口见遗留 916。解码后再扫（#1573，2026-11-21 合入，096f113，关闭遗留 916，release.md §3.211）：`redactSecretFieldsInJsonText` 加可选 `scrubValue`，不在密钥名字段下、含反斜杠的字符串值用 `JSON.parse` 解码自己的字面量后交给它（`scrubPlain`：先字面量、再值模式），变了才按 `JSON.stringify` 写回并计数，键名不扫、不递归；返回 `decodedSpans`，按原文的那一遍经 `scrubOutsideSpans` 只跑在这些字符串之外，避免把 `\"[redacted]\"` 改坏；截断点所在的字符串先去掉拆开的转义再解码；`maskResultText` 用 `scrubDecodedResultString`，`rescrubStoredToolCallResult` 用存量改写规则集，并只对以 `{` / `[` 开头、不含控制字符、`[redacted]` 前是名字规则分隔符的文本把拆坏的 `[redacted]"<值>\"` 改回 `\"[redacted]\"`；`gatePayloadKeptRaw` 对截断成文本的历史 Observation 同样解码后只计数。双重编码见遗留 917，纯文本 `\"…\"` 见遗留 918。控制台显示（#1558，2026-11-20 合入，74514ef，关闭遗留 902）：「会话凭证」的 Handle 列表、「成员与授权」的服务账号列表和撤销确认里显示会话短编号与备注（`HandleNote`），同一种会话的几行可以分清；自己签发和给服务账号签发时可以写备注，提示备注会写进审计、本工作区 owner 和审计员能读到；签发后服务列表刷新。备注拒绝与读出（#1560，2026-11-20 合入，c07d6bd）：备注像凭证时经 `refuseCredentialText` 返回 400 `credentials_in_text`、`details.field='note'`，与其他自由文本一致（原为 `invalid_params`，控制台对旧码的兜底随后去掉）；`list_handles` 和两种签发结果里的 `sessionNote` 都经 `shownHandleNote`（即 `shownFreeText`，遗留 420）读出，不可见字符显示 `\u{XXXX}`，更早存下的带凭证备注遮盖后显示；存量行不改。注释措辞见遗留 913。

**含疑似凭据的内容生效前二次确认（#526，2026-10-09 合入，无迁移；2026-10-09 维护者决定「二次确认」）**

- 检测器：`kernel/src/governance/redaction/credential-review.ts` 的 `findSuspectedSecrets` 就是 #520 的 `redactSecrets` 本身（新选项 `schemaLiterals`、`onRedacted`、`pathKey`），计数 == 脱敏器替换的值，返回 N 与至多 20 个点路径（`[i]` 表示数组项，段内形似密钥的键名打码、过长截断，从不含值片段）。调用参数（ActionRequest params、WorkerDefinition 与 Procedure 步骤参数）另按字段名计：名字是密钥名的字段下每个字符串与有限数字都算；文档内容（Skill 正文、Operation 定义）只按值计，JSON Schema 的 `properties.password` 是声明不算，但密钥名属性下的 `default` / `const` / `enum` / `examples` / `example` 字面量算。
- 键名也扫（#1129，遗留 444，13ecde8）：`redactSecrets` 遍历对象时键也过同一套高置信值模式（`shownKey`），命中部分换成 `[redacted]`、计数，路径按读出写法报告（如 `headers.Bearer [redacted]`）；遮蔽后撞名加 ` (2)`、` (3)`；键不计入 `maxChars`；键下面的值仍按原键名判 `isSecretKey`。写入拒绝、审计计数、读出遮蔽都经这一处，一起覆盖。`plan.ts` 的 `writtenOfRead`：读出时写法变了的键连同其下内容不算写入者写的，原样回传保留存储原值，改了这一步则遮蔽键在原位被拒。控制台 `showsMask` 也看键。
- 字段名规则：`packages/shared/src/secret-field-name.ts` 的 `namesASecretField` / `isSecretFieldValue` / `maskSecretFields`，内核计数、内核脱敏（工具调用记录与实时流、JSON 文本里的键值对、流式扣留）与控制台 `redactSensitive` 共用，没有第二份；排除用量计数（`maxTokens`、`inputTokens`、`tokenCount`、`tokenizer` 等），线性时间。`credential-review.test.ts` 的 609 行表格断言控制台遮住的 == 计数的 == 脱敏的。
- 执行点：`decide.ts`（理由门之后、迁移之前）；四个发布服务在自身校验之后、只对人的调用（内部发布没有 actor，无需确认）；`publishOperation` 先 `select … for update` 锁草稿再计数（审查发现的 TOCTOU，有双连接集成测试）；策略引擎新原因 `params_carry_suspected_credentials` 返回 `require_approval`。N > 0 且未带 `credentialsReviewed: true` 时 400 `credentials_review_required`（`details: { subject, suspectedSecretValues, suspectedSecretPaths }`，typed error `CredentialReviewRequiredError`）；审计与 Decision 记 `credentialReview: { suspectedSecretValues, confirmed }`。
- wire：`ActionRequestWire.suspectedSecretValues` / `suspectedSecretPaths`、`SystemActionPendingContent.suspectedSecretValues`（可选）；五个能力加 `credentialsReviewed?: boolean`，契约快照已更新。
- 控制台：`components/kit/credential-review.tsx` 与 `lib/credential-review.ts`；审批页抽屉列字段路径、勾选前「批准」禁用并有提示；对话审批卡 N > 0 时只给「去审批页核对」与拒绝（旧卡片从 400 得知）；审批列表「含凭据」标记；发布面（目录详情、三个编辑器的成功页、接入向导重分类）在首次被拒后提问，换草稿或版本即关闭问题，回到同一 `id@version` 保留勾选。
- 范围外：verify / attest 事实、`resolve_conflict`（写入时已脱敏）、本体发布（遗留 176）、`publish_manifest` / `confirm_gate_manifest`（人写的）、`observe_operation`（按设计免审批，遗留 175）。
- 遗留：172–178。

**observe 参数凭据审查、门侧结构守卫与审计统一脱敏（#532，2026-10-10 合入，无迁移；遗留 175 / 180 关闭）**

- 审查入口：`observe_operation` 与 `request_action` 的 observe 分支共用 kernel `reviewObserveParams`（`governance/redaction`）。拒绝集只含高置信字面值（`secret-values.ts`：PEM、JWT、厂商前缀密钥、`Authorization:` / `Proxy-Authorization:` 后 20 位以上带数字的 `Bearer` / `token`、规范 base64 且解码为可打印 `user:password` 的 `Basic`、URL 字面密码），`$VAR` / `${VAR}` 豁免，命中即 400 `credentials_in_observe_params`；其余按 #526 的计数放行并记 `credentialReview {suspectedSecretValues, suspectedSecretPaths}`（没有 `confirmed`）。
- 审计副本：Handle、人、平台三个通道的 `params` 副本与 approve / reject reason、`chat.rename`、`connection.request_cancelled` 的调用方字段都走 #526 的字段名规则 + 值模式；处理器仍拿原参数。
- 门侧结构守卫（`gatekeeper-base` `kinds/http.ts`）：只看名字不看值，在发请求前拒绝落到门拥有的东西上的调用方参数——认证头与门注入凭据用的头（大小写不敏感）、key / token / secret 类头、`X-Forwarded-*` / `X-Remote-User` / `Impersonate-*` / `Sudo`、账号 / 租户选择头、`Host` / `Forwarded` / 方法覆盖头（`isGateOwnedHeader`）；凭据 query 与预签名参数（`isGateOwnedQueryParam`，空 schema 的 GET 同样检查）；`x-in: cookie`；覆盖 binding 固定 query 的参数（不分大小写）。`GateOwnedParamRefusedError` 继承 `OperationRefusedError`，403 `operation_refused`，apply 释放幂等 key。分页游标：名字按 camelCase 拆词后只看 `token` 前一个词，分页 / 重试词放行，凭据词照拒。
- 定义生效点：`importOpenApi` 不再声明门拥有的参数（内核 `create_connection` 与门的 host 都走它）；手写 manifest 的标记 / 拒绝留给遗留 188，门 host 自行导入绕过 R-18 是遗留 189。`McpTransport` 加 `redirect: 'error'`。
- 缺陷类清单（门里所有调用方参数能影响身份、认证上下文或目标的路径，18 条）在 PR 描述；未堵的 body 身份参数、ssh 模式锚定、docker `id`、空 schema、manifestSource 重定向分别是遗留 195–199 与 execute 类审批。
- 遗留：183–199。

**模型选择处显示供应商健康（#530，2026-10-10 合入，无迁移；控制台审计 P0-2）**

- 规则：`@nexttime/shared` `providerHealth(provider, lastTest)` 按 `disabled` → `key_invalid` → `key_missing` → `url_unsafe` → `key_rejected`（上次测试拿到供应商自己的 401 / 403）→ `test_failed` → `tools_failed` → `untested` → `ok` 取第一条；测试后编辑过或模型已不在列表时测试作废。`providerHealthUsability` 映射为 `ok` / `unverified` / `warn` / `blocked`。供应商表也用同一规则。
- 传输：llm-proxy 是唯一知道凭据状态与测试结果的进程，在 `models.json` 同目录写 `provider-health.json`（启动、每次目录改写、测试、设置 / 清除密钥后；设置或清除密钥同时丢弃上次测试）。每项只有状态与测试时间；`ProviderHealthFileSchema` `.strict()`，多任何字段内核即丢弃整个文件。验收用 fake provider 时文件跟随 `MODELS_JSON_OUT_FILE` 写到验收目录。
- 内核：`readModelCatalogWithHealth` 给每个模型挂健康；`list_models` / `list_platform_models` 带可选 `health`（没有即未知），只作提示：目录成员校验（`set_agent_profile`、允许的模型、Worker 模型）用 `withHealth: false`，路由从不读它。`platform_overview` 的 `modelsAvailable` 只计显式 `ok`（文件缺失或无效时为 0），新增 `counts.modelsConfigured`、`providerHealthFile: ok|missing|invalid`、`modelProviders`。
- 原子写与安全读：llm-proxy `atomic-file.ts`（随机临时名、fsync、rename、目录 fsync、失败删临时文件、临时文件权限从第一个字节起等于目标）与 gatekeeper-base 本地 helper；`models.json` 与健康文件各一把锁、快照在锁内构建；启动时清扫中断写入留下的临时文件。健康文件改写失败时删除或清空旧文件，绝不留下过期状态。内核 `application/safe-file-read.ts`（`O_RDONLY|O_NOFOLLOW|O_NONBLOCK`、`fstat` 须为普通文件、读前读中都查大小上限、mtime 取自同一 fd），覆盖 `models.json`、健康文件、`channel.json`、备份标记。同类清单（谁写谁读、是否原子）在 PR 描述。
- 控制台：`components/kit/model-health.tsx`（`ModelOption` / `ModelHealthNote` / `ModelHealthTag`）用在全部 8 处模型选择与模型清单、工作区 × 模型矩阵；概览「需要人处理」按状态分组列出供应商。e2e 安装合成的 `provider-health.json`，`e2e/provider-health.spec.ts` 覆盖主路径与损坏 / 缺失。
- 遗留：200–205。

**崩溃重试与取消的状态修复（#534，2026-10-10 合入，无迁移）**

- 规则：结束一个 WorkerRun 的那次调用才决定它的 Task；Task 决定之后它名下不留活 run。`terminateWorkerRunRow` 返回 `true` 当且仅当本次调用完成了带状态条件的转换（`moved`）。
- `reactToSupervisorStatus`：`failed` 的不重试分支、`exited`、`terminated` 分支只在 `moved` 时失败 Task（重试分支本来就要求 `moved` 且赢得 `retry_count` bump，R-58）。reaper 时长上限清扫同样。
- `terminateTask`：先做带状态条件的取消并提交，再列出并终止全部未终止 run（与 `failTaskAndReapWorkerRuns` 同序；另一写入方先决定了 Task 也照样清扫）。审计顺序变为 `task.cancel` 在 `worker_run.terminate` 之前，返回值不变。
- `spawnWorkerRun`：Task 状态读 `for share`。与取消竞争只有两种结果：取消先提交，spawn 读到 `cancelled` 拒绝；spawn 先提交，取消之后的清扫看到这条 `provisioning` 行并终止它，spawn 的 `provisioning → running` 写入不生效并停容器。
- `spawnWorkerRunForRetry`：认领之后的每一步都在 `try` 里，找不到可衰减的 Handle（`!handleRow`）或任何 spawn 前异常都走 `failTaskAndReapWorkerRuns(…, 'worker_failed')`。
- 测试：`invoke.integration.test.ts` R-58 区块 6 个确定性屏障测试（迟到的反应、reaper 的 `terminate` 钩子里先跑轮询、取消清扫中跑崩溃反应、取消中看到 `terminated: requested`、取消 UPDATE 未提交时 spawn 等锁（`pg_stat_activity` 判定）、认领后无 Handle），各自去掉修复即红；原「与取消并发完成」用例改在取消的 UPDATE 前注入完成。
- 剩余崩溃窗口（bump 提交后进程崩溃、取消两个事务之间崩溃）与增量审查的三条（`exited` / `terminated` 守卫无测试、取消后回收前崩溃、终态 Task 不清扫）并进遗留 206；纵深防御见 207。历史影响统计见 `release.md` §3.22。
- 收尾（#1133，遗留 206、207，dfd472e）：reaper 遇到已决 Task 下的活 run 直接结束（`task_ended`），不改 Task、不重试；`terminateTask` 对终态 Task 不再提前返回，也清扫残留 run。取消的第二个事务没有并进第一个（`terminateTaskWith` 先锁 Task 再扫 run，与反应路径的锁顺序合并会死锁），改由 reaper 一个 tick 内兜底。「running 却没有活 run」由遗留 320 的 `run_lost` 覆盖。

**caddy 日志不记凭据；apply 不再把没做完的事报成 ok（#556，2026-10-15 合入，无迁移；遗留 236、252 关闭）**

- caddy：`deploy/caddy/Caddyfile` 只有一个站点。两个日志出口都加 `request>headers delete` 与 `request>uri regexp "=[^&#]*" "=REDACTED"`：站点 `log`（`http.log.access.log0`）与全局 `log default`（错误条目 `http.log.error.log0`、DEBUG 下 reverse_proxy 带 `request` 的条目都落在这里）。删全部请求头是 fail-closed，以后新增的凭据头不用改配置。
- 检查：`scripts/check-caddy-log-redaction.sh <base-url>` 经真实入口发合成探针（带 `X-Api-Key` 与 `?caddyprobe=…&token=…&format=…`），再数 `LOGS_SINCE` 以来 caddy 日志里禁用值的出现次数；`logged` 一项要求探针确实进了日志，所以检查不会空跑通过；`EXPECT_ERROR_ENTRY=1` 时要求 default logger 也被实测到。接入点：e2e（禁用值来自 `GITHUB_ENV`）、云端预演、`apply-release.sh` 第 7 步之后（`STEP caddy-log-redaction`，日志 `-caddy-log.log`）。
- 单文件挂载过期（一类问题）：从检出目录单文件 bind mount 进容器的配置，文件被换掉后旧容器仍读旧内容，`up -d` 只在定义或镜像变了时重建——caddy 因此一直读旧 Caddyfile，按 digest 固定的 backup / update-feed 一直读旧脚本。`apply-release.sh` 第 6 步之后按 `MOUNT_REFRESH`（`<service>:<检出文件>:<容器路径>`）逐个比较、不同或读不到就 `--force-recreate`；`scripts/validate-compose.mjs` 在 compose 新增未登记的单文件挂载时失败。
- RESULT：新增 `RESULT degraded=<step>[,…]`（与 `acceptance-failures=<n>` 可并存），只有 `failed-at` 退出 1；降级项为 backup-now、raw-secret-scrub（跳过或中途失败）、observations-compaction、backup-marker、update-feed-dir、egress-sources、mount-refresh、acceptance-fixtures（第 7 步后按 profile 差集找残留的测试容器）、caddy-log-redaction，每项打印补做命令。唯一按结果分支的调用方 `staging-rehearsal.sh` 解析 RESULT 行，degraded 判失败。
- 测试：`scripts/apply-release-result.test.mjs` 用桩 docker / git / chown / timeout / sleep 跑真实的 `apply-release.sh`，断言 RESULT 行、退出码、补做命令原文，以及备份失败时两个改数据的 CLI 都没被调用；接入 quality。
- 清洗 CLI（接 #549）：扫描时把每条只计数的行打印成 `counted <category> <workspace>/<id>`，不截断；报告行与审计仍只列前 20 个。llm-proxy 改写非 2xx 错误体时去掉 `content-encoding`。
- 遗留：257（2xx 透传的压缩头）、258（`?<token>` 查询串）。

**敏感值不再原样落库与回显（#549，2026-10-15 合入，core 0043；遗留 183–187、238 关闭）**

- 规则同源：地址规则是 `@nexttime/shared` 的 `addressCredential`（userinfo 里的密码；查询或片段参数带值且名字命中 `namesASecretField` 或 `ADDRESS_SECRET_QUERY_NAMES`：`sig`、`signature`、`x-amz-signature`、`x-goog-signature`、`key`、`pwd`、`pass`、`auth`），内核 `governance/connections/credentials.ts` 与控制台 `lib/gate-input.ts` 都调用它；预检 SQL `packages/kernel/src/cli/scrub-raw-secrets.preflight.sql` 逐字取 `ADDRESS_CREDENTIAL_SQL`，`scrub-raw-secrets.preflight.integration.test.ts` 在 PG 里对拍（SQL 是 TS 规则的上界）。
- 地址入口：`request_connection`、`create_connection`（target、endpoint、manifestSource）、`create_gate_instance`、`enable_gate_instance`（拒绝启用 target 带凭据的旧实例）、门公告 `/internal/gates/announce`（与库中旧值相同放行）、`registerGatekeeper`（Gatekeeper 对象唯一写入者，纵深防御）。带凭据一律 400，不写库、不抓取。
- 图写入收口：`substrate/graph/scrub-properties.ts` 的 `scrubGraphProperties` 用于 `SqlGraphStore.assertFact`（在同源比较之前遮蔽，同一段原文再断言仍判为 unchanged）、`supersedeFact`、`upsertObject`；`upsertObject({kernelAuthored: true})` 豁免 `meta-objects.ts` 的 7 处内核自写投影（Gatekeeper 的 `connectionSecretSalt`、已过「已核对凭据」的 Skill / Procedure / WorkerDefinition / Operation）。纯内容原语 `secret-values.ts` 移到 `substrate/redaction/`（depcruise 不许 substrate 依赖 governance），`governance/redaction/secret-values.ts` 只留 re-export。
- 读回与审计：`readTerminalOutcome` 读回时对 `data` / `reason` 再遮蔽一次（审计行不改，I11）；`platform-extension` 的 `toSearchQuery` 先递归删掉秘密字段再截 200 字；llm-proxy `upstream-error-body.ts` 对非 2xx 体按 64 KiB 上界读、替换真 key 字面量与 token 模式后重新序列化（`type` / `code` / `request_id` 只替换真 key），超界换成 provider 形状的错误，重算 `content-length`。
- 存量：CLI `packages/kernel/src/cli/scrub-raw-secrets.ts`（机制在 `application/platform/scrub-raw-secrets.ts`），默认 dry run，`--yes` 按批短事务改写 `turnReports` / `decisions` / `toolCallRecords`，其余 7 类只计数并列 id，写一条 `cli.raw_secrets_scrubbed`；`apply-release.sh` 在 `BACKUP_NOW` 之后跑（`release.md` §3.25）。core 0043 只放宽 `audit_records_actor_shape`。
- 控制台：`ui/Field.tsx` 的 `errorDetails`（服务端原文收进「技术细节」）；清单来源建议只取 origin + path；`RequestConnectionForm` / `CreateGateInstanceForm` / `EnableGateConfirm` 按字段与场景给说明。
- 遗留：236（C1，另开 PR，带 llm-proxy `content-encoding` 修复）、237、239–241、247–251。

**控制台审计剩余 P1：可读的名称与按角色的下一步（#541，2026-10-15 合入，无迁移；审计 P1-2 / 3 / 4 / 5 / 7 / 8 / 9 / 12 / 13 / 14 / 16）**

- 内核：`models.json` 的 `providers` 缺省为空（`{}` 是空目录，不再 503）；`platform_overview` 新增 `modelsCatalog: 'ok' | 'unreadable'`；`queryRecentPlatformWrites` 在最新 1000 条平台审计里取改动（读操作 = 注册表里 `capabilityHasSideEffects` 为假的能力，与控制台审计页默认过滤同一判定），概览与 `platform_status` 共用。契约快照只多了 `modelsCatalog`。
- 名称：`packages/web/src/lib/capability-labels.ts` 给全部能力、生命周期动作和其他审计动作配中文名与一句话说明，测试保证注册表每个能力都有、标签互不重复；审批详情、动作卡把 `policyDecision`、`actorRuntime` 原值换成中文。
- 角色判定：`roleSatisfiesMinRole` / `roleMayUseCapability` 与 auditor 白名单移到 `@nexttime/shared`（内核 re-export，行为不变），并新增 `CapabilityName`（注册表能力名的联合类型）与 `isCapabilityName`；控制台所有接收能力名的入口只收 `CapabilityName`。`HttpClient.roleGate` 发请求前按本工作区角色（来自 `get_workspace`，60 秒内复用）预检，内核一定会拒的本地直接返回 `forbidden` 并广播 `nexttime:capability-refused-locally`；角色读不到时照常发，平台级能力不检查。403 或旧角色被拦时立即重读角色，角色变了广播 `nexttime:caller-role-changed`。
- 路由：`lib/route-access.ts` 的 `ROUTE_REQUIRES` 给受限路由（审批、成员、审计、`platform*`）声明所需能力；侧栏 `roleMayOpen`、组件 `useCanOpen` / `RouteLink`（`components/kit/route-link.tsx`）、推送提示都问这张表，打不开时显示纯文字并写明谁能打开。
- 守卫：`packages/web/src/role-gating.guard.test.ts`：能力名字面量都已注册；角色受限的读写要么同文件 `can('<name>')`，要么在 `WRITE_GATED_AT_ENTRY` / `READ_GATED_AT_ENTRY` 里写明入口（白名单只能缩小）；用到受限路由 href 生成器的文件必须问路由表。正则实现的局限见遗留 235 / 243。
- 旅程：`packages/web/e2e/journeys/08-least-privilege.spec.ts` 用 operator / builder / member / auditor 四个账户打开侧栏可见的每一页并跟过所有站内链接，断言零 403、零本地拦截、没有只写着「你的角色不能看」的页；系统卡 gate 短 id 加 `data-volatile` 后截图时遮掉。
- 未改与后续：13 个多字段表单的灰按钮（遗留 244）；验收与审查的 P2 / P3 见遗留 242、243、245、246。

**入口实时上下文只放一次、进缓存前缀（#575，2026-10-16 合入，61d5735，无迁移；遗留 228、229 关闭）**

- **快照放置**（`platform-extension/src/modes/live-context.ts`，entry 与 interactive 共用）：一次运行的首次调用把上下文放在最新一条消息（本轮用户输入）之后；之后每次调用在同一位置逐字节重复这条消息，于是它和之前的历史一起落在上次调用写下的缓存前缀里。每次调用仍读一次内核（R-57 租约语义不变）：没变就不加东西；运行中途某段变了，只把变了的段作为「更新」放在最后（声明替换前面的同名段，变空写 `(none now)`），这条不缓存，断点留在它之前（沿用 `prompt-cache.ts`）。下一次运行开始（`before_agent_start`）时内容变了才在新输入之后重新放置、撤掉旧快照；锚点消息被 pi 压缩掉时重新放置。快照加更新始终等于当前状态。
- **读失败**（内核出错、超时、结果不是对象）：快照留在原位，最后放上一次的更新（如有）并注明「本次未刷新、可能已过期」，断点挪开；没有快照则不注入。运行开始时首次读失败，到第一次成功读时再决定是否重新放置（审查 #481 must-fix）。
- **Fact 簿记字段剔除**（`entry-context.ts`）：最近 Fact 渲染去掉 `activityId`、`observationId`、`lastObservationId`、`lastObservedAt` 与空值字段（`explain` 仍可查），采集器重复观测不再改变上下文；按 20 条 UUID 形 Fact 估算这一段缩小约 44%。段字段类型不对时按空段渲染，不再抛错；`renderEntryContext` 输出不变。worker 模式本来每次运行算一次、放在启动消息之前，未改。
- **228 结论**：门工具集合不变时每轮刷新不改变 tools 声明（按名字稳定、只追加、指纹不变不重注册，SDK 测试覆盖）；集合变化时 system 与工具合成一条放在开头、整段 miss，属预期且少见。
- **度量**：`prompt-cache.sdk.test.ts` 用真实 pi-ai 构造的 Anthropic 请求逐字节断言放置与断点；预发真实模型阶段新增 `STEP real-usage-entry turn_call=first|later|unattributed …`（只算 `sessions.kind = entry`，每次调用按调用时刻归到当时开着的 `agent_turn`，不用上报时解析的 `llm_usage.turn_id`）；入口容器 stderr 每次调用一行 `nexttime-entry check=live_context result=placed|reused|empty|kept_on_read_error`（只有段名与字符数）。
- **取舍**：下一次运行开始时上下文变了，旧快照之后的历史要重写一次缓存（计在 `turn_call=first`）；按候选运行约 88% 是同一 Turn 的后续调用，净收益为正。若多 Turn 数据显示 `first` 写入偏大，另评估「旧快照留在原位」。`entry-agent.yaml` 的措辞留给下一个改提示词的 PR（遗留 282）。
- **付费实测**（run 38850995613，main 61d5735，runs=1）：20 次调用 $0.275、每次 $0.0137（v0.46.0 为 $0.0144）；入口未缓存输入每次约 3.8k → 0.9k（−76%），后续调用命中率 81%；每个 Turn 首次调用平均写缓存约 8.4k、读约 5.2k。单次总价只降约 5%，原因是每个 Turn 先写一次缓存而这轮每 Turn 只有约 3 次入口调用；合入前的 $1.48 → $0.3–0.4 估算偏乐观。
- **后续 #582（6ca7e93）**：中途更新改为按条目（`entry-context.ts` 的 `renderSectionChange`）：待审批、任务、最近 Fact、先例只列新增、改变（新行带旧条目 id 时算替换）和移出的条目，移出的有 id 只写 id；图概览只列变了的计数，结尾说明只在它变了时重发；按条目写比整段还长时整段重发。interactive 走同一渲染器，worker 模式无中途更新不涉及。`staging-rehearsal.sh` 把拆分查询抽成共享 CTE，新增 `STEP real-usage-entry-call`（每次入口调用：Turn 序号、调用序号、未缓存输入、读写缓存、输出；未归属写 `turn=- call=-`）。未跑付费实测；按条目去重的小瑕疵见遗留 298。

**U0 — pi 0.99.2 → 1.1.0（#481，2026-10-08 合入）**

- **目标版本**：方案写 1.0.2，开工时 npm `latest` 已是 1.1.0，直接升 1.1.0；核对覆盖 1.0.0–1.1.0 全部变更。逐行核对表在
  `runbooks/pi-upgrade.md` §2.5，本节只记改了什么。
- **版本**：`pi.version`、`platform-extension/package.json` 两个字段 → 1.1.0，`pnpm-lock.yaml` 更新。`pnpm -r typecheck` 不需要改
  任何代码（0.99 那次要改测试桩，这次没有）；`platform-extension` 124 / 124。
- **镜像安装方式**：1.0.1 起 pi 不再发布 `npm-shrinkwrap.json`，`npm install -g` 装出的依赖树随构建时间漂移。pi CLI 是自包含
  bundle（pi-ai 等已内联），漂的是 bundle 的外部依赖与 `/opt/pi` 文件树，不是 pi 执行的代码。新增
  `deploy/worker-runtime/pi/{package.json,package-lock.json}`，Dockerfile 改为 `npm ci` 装进 `/opt/pi` 并软链
  `/usr/local/bin/pi`，构建时校验已装 pi 等于 `pi.version`；`check-pi-version-consistency.sh` 加两条（依赖与锁文件版本）。
  升级步骤因此多一步 `npm install --package-lock-only`（`pi-upgrade.md` §4 第 2 步）。
- **llm-proxy**：1.0.1 起 pi 对 Anthropic 的中途工具变更改用 `inline-tools-2026-09-15` + `tool_addition` 内联定义。
  `FORWARDED_ANTHROPIC_BETAS` 加这个值（旧值保留给回滚镜像）；`stripProviderServerTools` 对 Anthropic 消息里与数组形态顶层
  `system` 里的 `tool_addition` 只保留客户端工具定义，否则内联定义会成为绕过 R-30 / D-29 剥离的新通道。平台 `models.json`
  不写 `compat`，今天的平台流量不走这条路，修的是"放行 beta 之后"的口子。`pi-upgrade.md` §2 耦合面表补了这一行。
- **测试**：`outbound-policy.test.ts` 四个新用例（pi 1.1 真实请求形状原样通过、内联服务端工具与未知形状被剥离、顶层
  `system` 同样过滤、OpenAI kind 不误伤）；`bridge.test.ts` 加 `agent_settled.aborted` / `tool_execution_end.durationMs` 形状。
- **真实运行**：开发机（node 22）两版各三种模式 + 本 PR 构建的镜像内（node 24、真实 `entrypoint.sh`、`--internal` 网络）
  三种模式，结果逐条相同（§2.5）。探针脚本没有入库：U2 运行时一致性套件会把它做成 CI 步骤，届时按 U2 的设计落地，
  而不是先固化一个临时脚本。
- **未做 / 待主机**：主机 S1–S4 + S5.7 真实模型回归；回滚目标 `nexttime-ai-worker-runtime:pi-0.99.2` 需保留并在
  `WORKER_IMAGE_ALLOWLIST` 里（`pi-upgrade.md` §7）。
- **遗留**：U2 加 beta 常量对照白名单的静态检查；镜像 label 的 `PI_VERSION` 构建参数未受构建断言约束（本 PR 之前就有）。
  两项记为 STATUS 遗留 132。

