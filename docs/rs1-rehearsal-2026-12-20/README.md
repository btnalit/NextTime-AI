# RS1 沙箱演练（2026-12-20，v0.72.0）

> 彩排，不计入 RS1 的 10 个真实目标：RS1 的样本必须是维护者日常旅程在主机上的真实目标，运行指纹含平台版本与镜像，
> E2 按指纹分段（`global-roadmap-2026-10-16.md` §6 RS1 行）。本页是时点快照，不随代码更新；遗留以 `STATUS.md` 为准。
> 时间都是 UTC。演练用一次性沙箱，替身业务、账号、工作区都是自建的，不涉及主机；账号写角色名，不写 id。
> 原稿是 #1841；合并线程 2026-12-21 照文档席位的意见改了第 5 节三处措辞（发现 2、4、6）并补上登记结果，其余照原稿。

## 结论

- **RS1 出口三条在沙箱里都走通了**：12 个目标全部结束，9 个记达成、3 个未达成（有自然失败），都能用 `get_goal` 和
  控制台的目标页查到；逐目标原始数据在 [`goals.csv`](goals.csv)。
- **主机报告 `host-upgrades/2026-11-27-v0.63.0-to-v0.70.1.md` §9 留给首个 RS1 目标的三项都通过**：入口容器按契约 3 的
  镜像建起；规划器与评审员容器都有 `nexttime-selfcheck check=builtin_tools result=ok set=read_only` 和 label
  `nexttime.builtin-tools=read_only`；旅程端到端可跑。
- **发现 7 条**（第 5 节），其中第 1、2、4、5 条会让主机上的 RS1 样本失真或卡住，建议开 RS1 之前定处理办法。
- **只检验平台机制，不代表真实模型**：所有模型调用由驱动演练的会话经中继逐次作答（第 3 节）。

## 1. RS1 是什么

- `global-roadmap-2026-10-16.md` §6：维护者选一条日常旅程持续跑，累计 10 个以上真实目标，其中有失败的，在控制台可查；
  四个必填项是旅程、负责人、开始日、检查点日。选择标准：每周自然发生 3 次以上；结束状态能被已接入的门观察到；至少一步
  执行类动作要审批；做错可撤回、不碰其他服务；会自然失败。
- 检查点 2026-12-03 顺延到功能补齐的版本上主机后重定（路线图 §7、`STATUS.md` §2「主机」行），下次主机目标是 v0.72.0。
- 等 RS1 样本的下游：RS4 三个读数、RS5、AN5、遗留 1083、1106、1072 等。RS2、RS3、RS4 在 v0.72.0 里还没有实现。

## 2. 环境

| 项 | 做法 |
|---|---|
| 版本 | v0.72.0（`31bc5c65`）的发布镜像，`pull-images.sh` 用 cosign 验签通过 |
| 安装 | `staging-rehearsal.sh` 第 1–9 步（同版本，停在 apply 之前）：迁移 194 个文件，17 个服务在跑，docker 门 `enabled` |
| 沙箱适配 | 没有 IPv6、没有 gVisor、出网经会话代理等，只改沙箱本地检出，见 [`sandbox-adaptations.md`](sandbox-adaptations.md) |
| 业务 | 替身 compose 项目 `rs1demo`：db、cache、api、web、worker 五个服务，api 依赖 db、web 依赖 api，故障用文件注入（[`demo/`](demo/)） |
| 门 | 只接 docker 门（观察类：`containers.list`、`container.inspect`、`container.logs_tail`、`compose.ls`；执行类：`container.restart` medium，`compose.up` / `compose.down` high） |
| 工作区 | 一个 standard 工作区，owner 是请求人；ops-runner 发布在中继模型上；后来加了第二个 owner 作审批人（发现 2） |

## 3. 模型：中继

[`tools/relay.mjs`](tools/relay.mjs) 是一个 OpenAI 兼容的中继，像 fake-llm 一样作为 llm-proxy 的上游
（`config/llm-providers.yaml` 加 key 文件，再 `gen-models`）。平台每次调模型，请求落成一个文件，由驱动演练的会话读上下文、
按工具 schema 写回答，中继再按 SSE 回给 pi；平台侧照常经 llm-proxy、Handle 和 `llm_usage`。等待期间中继每 5 秒发一行
SSE 注释，避免 llm-proxy 的上游空闲超时。[`tools/q.py`](tools/q.py) 是读请求、写回答的小工具。

- 107 次请求，104 次完成：入口 43（含最初 3 次因中继没及时发响应头被 llm-proxy 断开的，修好后再没有出现）、目标步骤的
  Worker 55、直接委派的 Worker 3、评审员 5、规划器 1（[`llm-calls.csv`](llm-calls.csv)）。
- `llm_usage` 的 token 是中继按字符数除以 4 估的（输入约 140 万、输出约 1 万），不是供应商的数字，不能用来定遗留 1106 的预设。
- 所有角色都是同一个模型，平台在评审记录里如实标了 `sameModel: true`；演练者知道这是演练，`propose_goal` 首调失败率这类
  模型行为数字不可信。

## 4. 结果

### 4.1 假模型验收（零额度）

| 套件 | 结果 |
|---|---|
| S3 | 34/0 |
| S1 | 24/0，1 条 NOTE（公网出站，沙箱限制） |
| S2 | 223/0，2 条 NOTE（公网出站；`admin-agent-tickets` 授权门，与 2026-11-27 主机相同） |
| S4 | 17/0 |

S2 第一次在开头 `ops-runner-yaml` 失败，原因是发现 6；设 `COMPOSE_PROGRESS=quiet` 后重跑全过。

### 4.2 旅程：12 个目标，另有 2 次不建目标的对话

请求人每次新开一个对话，用自然的中文提需求；执行类动作都由人在审批里批或拒。

| # | 场景 | 结果 | `outcome_basis` | 人介入 |
|---|---|---|---|---|
| — | shop-api 停了（单步，入口直接委派 `invoke_worker`） | 已恢复 | — | 1 |
| G02 | shop-db 停了导致下单失败，两步恢复 | 达成（人改过一次检查） | verified_by_check | 4 |
| G03 | shop-cache 配置坏，先重启试试 | 未达成（自然失败） | requester | 3 |
| G04 | shop-worker 内存告警例行重启 | 达成（检查开工前就成立） | verified_by_check | 2 |
| G05 | shop-web 卡死，重启 | 达成（**实际没修好**，发现 1） | verified_by_check | 2 |
| G06 | 维护窗口停整个项目 | 达成 | verified_by_check | 2 |
| G07 | 维护结束拉起整个项目 | 达成 | verified_by_check | 2 |
| — | 重启不存在的 shop-payments | 入口核实后没有建目标 | — | 0 |
| G09 | 高峰期重启被拒 | 未达成（步骤 `action_refused`，平台判断正确） | requester | 3 |
| G10 | 监控误报，只读确认 | 达成（检查开工前就成立） | verified_by_check | 1 |
| G11 | 巡检并处理（巡检步骤的输出经 bindings 传给处理步骤） | 达成 | verified_by_check | 2 |
| G12 | 整理报错时间线（评审 + 请求人确认） | 达成（人覆盖了评审，发现 4） | requester | 5 |
| G13 | 核实换 v2 镜像（确认时选 `planner: "propose"`） | 未达成（自然失败，规划器答 `no_revision`） | requester | 3 |
| G14 | 值班简报（平台检查 + 评审） | 达成 | reviewer_assessed | 1 |

现在就能算的两个读数（RS4 的前两个；第三个「事后反证率」要 RS3）：

- 记达成 9 个，其中 `verified_by_check` 7 个；去掉检查开工前就成立的 G04、G10，剩 5 个；这 5 个里 G05 实际没修好。
- 每个目标人介入平均 2.5 次（确认、批准或拒绝、改计划、恢复、结束，见 `goals.csv` 的 `human_interventions`）。
  决策耗时没有意义，审批都是当场批的。

## 5. 发现与建议的处理

登记结果（2026-12-21）：发现 1 → 遗留 1149；发现 2 → 写进路线图 §6 RS1 行的前提；发现 3 → 归 RS2；发现 4 → 1150；发现 5 → 1151；
发现 6 → 1152；发现 7 的 docker 门一条 → 1153，其余三条 → 1155。

1. **没修好的故障记成了 `verified_by_check` 达成（G05）。** Worker 报告「重启后仍不健康」并写了 `unfinished`；验收检查在首次
   观察后 15 分钟内最多试 5 次（`acceptance-check.ts` 的 `DEFAULT_ACCEPTANCE_CHECK_MAX_DURATION_MS`），这期间人手工修好了根因
   并做了维护重启，检查于是通过。达成记在这个目标的计划上，`find_goal_precedents` 也把它当 `positive` 先例。真实旅程里，
   人在目标 verifying 时自己动手很常见。RS2 只在第一步之前取基线，RS3 只接受本人事后标没达成，都管不到这种情况。
   建议：阶段内处理（「失败被记成成功」会污染 RS1 样本，外部评审核对 2026-12-10 定过这类问题先修）。在平台改之前，RS1 的原始
   记录里人工标出 verifying 期间有人工操作的目标；平台侧可以考虑在 verifying 期间、检查涉及的对象上出现不属于本目标的执行类
   动作（审计可见）时，在结果里标出来，并且不把它当正例先例。
2. **高影响操作在只有一个人的工作区里批不了（G06、G07）。** `compose.down` / `compose.up` 是 high，请求人自己批准被拒
   （I8，403，`requester_can_approve` 默认为 false），还必须写理由。加了第二个 owner 才批下来。工作区的审批策略可以改这个默认值，
   但高影响操作不建议让请求人自己批。建议：阶段内处理，作为 RS1 旅程选择的前提：要么旅程里不放 high 的步骤，要么开始前给主机
   工作区定好第二审批人，并写进 RS1 的四个必填项旁边。
3. **检查开工前就成立的目标照样记达成（G04、G10），`propose_goal` 也不提示。** 这就是 RS2 要解决的，不另登记。G04 和 G09
   可以直接当 RS2 的用例：RS2 上线后两者都应该在第一步之前暂停；G10 是只读目标，检查按 RS2 算「要求保持」，应照常达成。
   在 RS2 上主机之前，RS1 的达成率要人工剔除这类目标。
4. **评审员拿不到报告正文（G12）。** Worker 按 ops-runner 系统提示把正文写进 `artifacts[].content`，评审员只收到步骤的
   `output`（为空）和一个空的文件目录，两轮都只能打 null，目标暂停。改成步骤声明 `outputSchema` 后能评了，但「准确」这种
   事实标准评审员没有原始数据可核对，仍判不了，最后人覆盖评审判达成（记进 `overriddenChecks`）。入口和 ops-runner 的提示词
   都没说「被评审的步骤要把正文放进 output」。建议：阶段内处理（目标在用户眼前卡住，只能靠人覆盖评审）：提示词补一句，或把
   artifacts 的正文交给评审员；评审标准的说明里写明它不做事实核对。
5. **RS1 要的慢查询样本没有任何地方在收。** 遗留 1083 等 RS1 的慢查询样本定语句超时，但 v0.72.0 的 postgres 是
   `log_min_duration_statement = -1`，也没装 `pg_stat_statements`。照现在的配置跑三周也拿不到样本。建议：阶段内处理，
   上主机开 RS1 时一并打开其中一个，并在 RS1 的原始记录里写明取样方式。
6. **较新的 docker compose 让 S2 在开头失败。** 演练里是 5.8.1，合并线程在 5.7.1 上也复现了：`docker compose run` 把进度行
   打到 stderr，`accept_s2.sh` 的 `ops_runner_step` 用 `2>&1` 收输出再判断是否 JSON，于是 `ops-runner-yaml` 失败；设
   `COMPOSE_PROGRESS=quiet` 可绕过。与 RS1 无关，但主机升级 compose 后验收会挡住。建议：阶段内处理（小改：把 JSON 与
   compose 的输出分开收；`COMPOSE_PROGRESS=quiet` 只去掉进度行，是临时绕法）。
7. **其他，不影响样本：**
   - 入口写检查时容易用错观察操作：`container.inspect` 的 `status` 只有启动时间、不带健康状态（G02 第一轮因此失败，人改成
     `containers.list` 后通过）。平台拒绝了一条在空列表上也成立的检查（G06），这个守卫有效。建议挂起：等真实模型在 RS1 里
     出现同类错误再看是改门的描述还是提示词。
   - 规划器只在确认时选了 `planner: "propose"` 才会在检查失败后被叫起（G13）；默认确认的目标（G02、G03）暂停后只能靠人。
     建议挂起：RS1 样本里看人有多少次要自己改计划再定默认值。
   - docker 门能看到也能重启平台自己的容器（kernel、llm-proxy 等都在 `containers.list` 里），「不碰主机上其他服务」现在只靠
     Worker 输入里的一句话和人工审批。建议挂起：RS1 的旅程只放替身或专用的容器，之后再看要不要给门加拒绝清单。
   - cosign 的签名身份区分仓库名大小写，检出 origin 写成小写时验签失败。建议挂起：主机检出已是正确写法，换主机时
     `host-checkout.md` 再看要不要写明。

## 6. 没覆盖的

- 真实模型：需要供应商的 key，这次没有用。
- 长期运行与三周检查点：沙箱会被回收，只能在主机上做。
- 维护者的真实旅程：只记在 `docs/private/`，这次用替身。
- 图谱 Fact 做验收（`fact_predicate`）、ssh 与 http 门、单人审批的流程：都没跑到。RS2 合入后用同一套场景复跑时补上。

## 7. 怎么复现

1. 在一次性的 Linux + Docker 主机上（以 root、在完整克隆的根目录），按 `staging-rehearsal.sh` 的第 1–9 步装 v0.72.0，
   主机条件不满足时照 [`sandbox-adaptations.md`](sandbox-adaptations.md) 本地适配，跑基线 S3、S1、S2、S4。
2. `docker compose -f demo/docker-compose.yml up -d` 起替身业务。
3. 跑 [`tools/rs1-setup.sh`](tools/rs1-setup.sh)：起中继（挂在 compose 的 `control` 网络上，别名 `rs1-relay`），
   再建 provider、工作区、docker 门、ops-runner、AgentProfile 模型。需要环境变量 `RS1_WORK`（检出与数据目录的上级）和
   `RS1_SECRETS`（0700 目录，放本次的 API key）。
4. 用 [`tools/rs1.sh`](tools/rs1.sh) 以请求人身份开对话、发消息、批准或拒绝、确认目标；用 `tools/q.py list|show|ans` 作答
   模型请求；结束后用 [`tools/goals.sql`](tools/goals.sql) 导出 `goals.csv` 的原始列。
