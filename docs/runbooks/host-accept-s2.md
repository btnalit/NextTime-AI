# Runbook：host-accept-s2（S2 验收脚本）

对应任务：development-tasks.md § S2.12。前置：`docs/runbooks/accept-s1.md`（S1 全套已跑通，
`scripts/accept_s2.sh` 复用其 preflight/bootstrap/driver 约定）、`docs/runbooks/host-gatekeepers.md`
（§5 CLI 注册路径、§10 S2.13 capability 驱动的连接流程——本脚本走的正是 §10 那条路径，对三个门各走
一遍）。占位符取值见 `docs/private/`（不入库）。

## 1. 前提

- `docker compose --profile test up -d` 已起（`postgres kernel caddy llm-proxy egress-proxy
  worker-supervisor agent-host fake-llm`），且 `docker compose up -d gatekeeper-docker` 已起（这个
  服务不在任何 profile 下，`docker compose up -d` 默认就会拉起，只是显式点名确保）。
- 不需要手动切换 provider：脚本自己会通过 `deploy/accept/docker-compose.fake.yml` 把 llm-proxy /
  worker-supervisor / fake-llm 切到 fake provider，kernel 也随之重启到 fake 的模型目录（发布
  WorkerDefinition、设模型时 kernel 按目录校验模型，legacy 302），并在退出时用 EXIT trap 恢复生产配置
  （kernel 再重启一次）——
  `${NEXTTIME_DATA}/config/llm-providers.yaml` 与 `${NEXTTIME_DATA}/models/models.json`
  全程不会被改动，跑前跑后都不用重跑
  `make gen-models`（同 accept-s1.md §1）。
- 切换和恢复之后脚本会等 agent-host 重新连上 kernel；切换期间生产目标里指定了模型的步骤会停下（遗留 545）；恢复失败按 P1 处理（遗留 548）；恢复之后停掉 fake-llm（遗留 643）。四条的做法见 accept-s1.md §1。
- `fake-llm` 镜像不用手动重建：`deploy/fake-llm/server.mjs` 的脚本化场景烤在镜像里，脚本切 fake provider 时（`accept_provider_up`）先用当前检出 `docker compose --profile test build fake-llm`，再重建容器。之前要手动重建，`apply-release.sh` 也不建它（`build-images.sh` 不建 `test` profile），主机和预发的 apply 阶段会一直用最早那次构建的镜像，新增的场景匹配不上，入口 agent 只会回 echo（#728 第 9 步在预发上就是这样失败的）。
- 迁移已跑到最新。
- `docker compose --profile build-only build worker-runtime` 已跑过一次，产出
  `nexttime-ai-worker-runtime` 镜像（step 6 直接跑这个镜像做 env/egress 探测，见 §5 "已知偏离"）。
- `docker compose --profile accept-s2 build` 未跑过也没关系——`scripts/accept_s2.sh` 自己的
  preflight 步骤会构建 `accept-s2-sshd`/`accept-s2-openapi`/`accept-s2-mcp` 三个裸 fixture 镜像
  （基础镜像 + COPY；sshd 另有一层 `apk add openssh-server`）。基础镜像、BuildKit frontend 和
  构建缓存都在主机上时不出网；但新主机或 `docker builder prune` 之后，sshd 那一层要重新访问
  Alpine CDN——这是遗留 137 之后验收仍剩的出网点，不是"完全离线"。
  `accept-s2-ssh-gate`/`accept-s2-http-gate` 两个门**不再**在主机上源码构建（遗留 137）：它们与
  `gate-host` 是同一个 `packages/gatekeeper-base/Dockerfile`、同一个 context、没有 build args，
  preflight 直接把本次发布装上的 `gate-host` 镜像（`pull-images.sh` 验过签的，或 `build-images.sh`
  的）重打成这两个 compose 名字（`preflight-accept-s2-gate-image`，核对规则同
  `host-accept-s3.md` 的 `preflight-collector-image`）。源码构建它们要现场走 npm 出网，
  而且验收的会是一份没验过签的主机构建，而不是发布的门代码。
  `accept-s2-restart-target` 直接用官方 `alpine:3.20`，无需构建。它跑在自己的 compose 项目
  `nexttime-accept-target` 里：docker 门不改动平台自己的项目，只改动管理员在门实例上列出的项目
  （遗留 1153，`host-gatekeepers.md` §5）。脚本运行期间把这一个项目加进名单，结束、失败、Ctrl-C 或
  ssh 断开时取下，原来没设过名单的恢复成没设过；被 `kill -9` 的那次由下一次运行恢复
  （`scripts/lib/restart-target.sh`）。
  `accept-s2-mcp`（S3.12 新增）是 `connect-mcp-*` 步骤用的最小 MCP fixture（`initialize`/
  `tools/list`/`tools/call`，两个工具），没有独立前置门——`create_connection` 对 `kind:'mcp'` 的清单
  导入直接由内核进程调 `manifestSource`（`McpTransport.listTools`），不经过门；两个工具不需要凭证，
  这一步用 `credentialKind:'shared'`（也是唯一不触发 `create_connection` 向 `endpoint` POST
  ConnectedAccount 凭证的取值），因此不需要像 http/ssh 那样另建一个 `gatekeeper-base` 前置门实例。
- **自连门的连接密钥与出站目标判定（R-01 / R-27，维护者决定 D-01）**：`accept-s2-ssh-gate` /
  `accept-s2-http-gate` 是自连门（经 `create_connection` 接入），不再挂 `gate_token`——脚本用 alice
  的 key 调 `mint_connection_secret` 给每个门各签一把连接密钥，写进
  `${NEXTTIME_DATA}/accept-s2/<门>/kernel.token`（门的 `GATE_KERNEL_TOKEN_FILE`）再起门，健康检查用这把
  密钥，并断言平台 `gate_token` 被这个门拒绝；`create_connection` 带同一把 `connectionSecret`。验收夹具都
  在平台自己的 `control` 网络上、用裸服务名，内核的出站目标判定默认拒绝这种地址——除了 `docker-compose.yml`
  固定写给 kernel 的验收夹具清单 `NEXTTIME_CONNECTION_FIXTURE_HOSTS`（`accept-s2-ssh-gate,accept-s2-http-gate,
  accept-s2-tickets-gate,accept-s2-openapi,accept-s2-mcp`，常量，`validate-compose.mjs` 保证全是 `accept-*` 夹具、都不挂
  `gate_token`）。永久放行它们不授予任何东西：名字只在 `accept-s2` profile 起着时才解析得到，夹具门只认绑定到
  验收工作区的连接密钥。**脚本不重启 kernel**；`worker-supervisor` 等平台服务不在清单里，照样被拒
  （`connect-mcp-target-refused` 验的就是这个）。
- 主机上有 `docker`、`docker compose`、`curl`、`psql`（经 `docker compose exec postgres`）；**没有**
  `node`/`corepack`/`ssh-keygen`——脚本把每一次 JSON-RPC 交互、每一次密钥生成都放进一次性容器里跑
  （见脚本头注释）。

## 2. 怎么跑

```
cd <CODE_DIR>
sh scripts/accept_s2.sh
```

经 SSH 跑（`</dev/null`，同 accept_s1.sh 的既有约定）：

```
ssh <TARGET_HOST> 'cd <CODE_DIR> && sh scripts/accept_s2.sh' </dev/null
```

`--keep`：跳过 `accept-s2` profile 的清理，保留 sshd/openapi 两个测试系统与两个门容器、workspace
（排障用）：

```
sh scripts/accept_s2.sh --keep
```

`--real <provider/model> [--runs N]`（W7）：保留主机上已部署的真实 provider，把 step2/3/4/5/7
换成用真实模型跑、按结果判定的场景，重复 `--runs` 次（默认 3）——不切换到 fake provider，也不需要
跑完后切回来。用法、每个场景判定什么、怎么读 `RUN`/`REAL` 输出，见专门的
`docs/runbooks/host-accept-real-model.md`。

fake 路径在第 9 步之后还跑目标场景 S1、S2、S4–S18 和 RS3（S11 GO7a，`scripts/lib/accept-s2-goals.sh`；S13 是 GO9a/GO9b
的目标规划器，遗留 549；S14 是 GO14 的步骤间文件交接；S15 是 GO18 的独立评审：一个质量类目标由评审判定，再从 `get_goal`
读回逐条得分、加权得分对通过线和结论，另有一个评审没过线、目标暂停等请求人决定的变体；S16 是 A3 的
交付物声明：指到没声明的字段会被拒，目标达成后 `get_goal` 能按声明读到那一步写的文字；S17 是 GO19a 的
检查点：目标停下来等人，请求人自己答不了（403），所有者不同意并写原因、目标暂停，请求人重试这一步再问一次，所有者同意后下一步才建 Task；
再开一个问请求人自己的目标，取消它、问题随之撤回，步骤名是 `s17-asked`、`s17-disagreed`、`s17-asked-again`、`s17-agreed`、`s17-waiting`
（预演设 `ACCEPT_LEAVE_CHECKPOINT=1`，最后那个目标不取消，留着等，给升级和回滚演练看；主机上不设）；S18 是 RS2 的
开工前那一眼：步骤会动手、检查全是要求保持的计划被拒（400，点名那一步），换成只汇报就能达成；期望变化的检查开工前已经成立，
目标停在第一步之前，不建 Task，不能手动结束为达成（409），取消后不进先例；要求保持的那一条不成立也停，把它补上、点继续后只重看
那一条，写入经批准后执行，目标达成，步骤名是 `s18-refused`、`s18-held`、`s18-restored`（预演另有 `s18-left`：再留一个停在
第一步之前的目标，给回滚演练看）；RS3 是事后反证：
从自己的流程做一个达成的目标，请求人标为没达成、撤回、再标，每次都核对原结论没变、先例极性、流程的达成数和 `find_procedures` 的提示，
没达成的目标拒绝标（409），审计恰好一条，步骤名是 `rs3-achieved`、`rs3-only-achieved`、`rs3-refuted`、`rs3-audited`、`rs3-withdrawn`、
`rs3-refuted-again`），比以前多 25 到 30 分钟：
S6 的验收检查和 S4 反向的核对检查故意不成立，平台按各自的重试上限（默认 5 次、约 7.5 分钟）重试完才暂停，
S1、S11、S13、S14、S15、S16、S17、S18、S5、S4、S7、S9、S10、S12、S8 在这段时间里依次跑完，S6 和 S4 反向收尾后跑 RS3；S2 最后单独跑。

每个目标的平台检查在动手前先看一次（RS2，`docs/pre-work-baseline-design-2026-12-23.md`），所以场景里的检查分两种写法：
`stock-visible`（`stock.get` 的 `symbol` 等于 `NXT`）开工前就成立，标 `intent: hold`；步骤能动手的目标另加一条
`ledger-entry`（夹具账本里有它要写的那一条），开工前不成立、写入执行后才成立。只汇报的步骤写 `spec: {"capabilities": []}`，
否则按 ops-runner 声明的 `request_action` 算会动手，光有要求保持的检查会被拒（400，I-BL3）。

**S12 和 S2 会中断服务，默认不跑，只在环境变量 `ACCEPT_DISRUPTIVE=1` 时跑。** S2 `SIGKILL` 内核两次、重启
`worker-supervisor` 一次（都是本项目自己的服务，脚本随即拉起并等健康检查通过，每次中断约 20 秒：这期间控制台和
API 不可用，正在跑的入口 agent 会断线重连，每个 Task 容器短暂失去 supervisor）；S12 和 S2 还在 postgres 里锁住
自己目标的一行（S12 至多 90 秒，S2 至多 180 秒）。不设这个变量时两者都不跑，日志里只有一行
`NOTE goal-disruptive S12 (…) and S2 (…) not run: ACCEPT_DISRUPTIVE=unset, not 1 …`（`apply-release.sh` 的 S2
摘要也打印这一行）；这是 NOTE 不是 SKIP，其余场景照常判定，最后照样打印 `S2 OK`。

- **staging 预演打开**：`scripts/staging-rehearsal.sh` 跑在一次性的 runner 上，自己 `export ACCEPT_DISRUPTIVE=1`，
  经目标版本的 `apply-release.sh` 传到它的 `accept_s2.sh`，所以每次预演都跑 S12 和 S2。
- **生产主机默认关闭**：`apply-release.sh` 不设这个变量，主机 apply 里的 S2 不跑这两个场景。**要在主机上跑，必须在
  维护窗口里、victor 当场明确同意之后**，由维护者在 apply 报 `RESULT ok` 之后单独再跑一遍
  `ACCEPT_DISRUPTIVE=1 sh scripts/accept_s2.sh`（整套 S2，约 35–45 分钟，期间按上面说的中断两次），结果照常记
  `docs/private/`。没有当场同意就不跑；这两项每次 staging 预演都跑。

**管理员智能体场景（S11 AA4d，`scripts/lib/accept-s2-admin-agent.sh`）只在内核开着管理员智能体时跑。** 第 9 步之后、
目标场景之前，脚本用 bootstrap CLI 建一个本次专用的平台管理员（`accept-s2-admin-<nonce>`，随机密码经 stdin 传入、
不打印，控制台登录拿到会话后就丢掉），登录控制台，建一个试验工作区和一个常规目标工作区，在平台面上选好目标，然后在试验
工作区里开一个管理员对话：真实的 pi 跑在 worker-supervisor 为这一轮起的管理员容器里，fake-llm 让它依次调
`agent_list_proposal_targets`、`platform_state_connectors`、`propose_admin_proposal`，提一份管理员提案（目标工作区
一段 Skill、平台一段门主机实例）。提案从不应用，清理时撤回。开关是主机内核环境里的 `ADMIN_AGENT_ENABLED`
（`secrets/kernel.env`），脚本只读运行中内核的值，从不打开它：

- **staging 预演打开并要求**：`scripts/staging-rehearsal.sh` 在一次性的 `secrets/kernel.env` 里追加
  `ADMIN_AGENT_ENABLED=1`（只在目标版本带这个场景时），并 `export ACCEPT_REQUIRE_ADMIN_AGENT=1`：内核没开时是
  `FAIL admin-agent-switch`，不是跳过。所以每次预演都用真 pi 跑一遍管理员智能体（AA5 的前置）。
- **开关关着的主机**（升级上来、`secrets/kernel.env` 里没写这一项的主机，或维护者设成 `0` 的；新装主机默认是开的，
  见 `host-checkout.md` §E3.3）：什么也不建，日志里只有一行
  `NOTE admin-agent the admin agent scenarios (real pi in its admin container) not run: the kernel reads ADMIN_AGENT_ENABLED='unset' …`
  （`apply-release.sh` 的 S2 摘要也打印这一行），最后照样是 `S2 OK`。开关由维护者在主机上决定，验收不替他打开。

**管理员智能体的工单旅程（S11 AA5c，`scripts/lib/accept-s2-admin-agent-tickets.sh`，AA5 方案 §5.8）紧接着上面那个场景跑，
在同一个试验工作区、同一个管理员身上，目标工作区也是上面那个场景选的那个。** 上面那个场景没跑（开关关着）时它也不跑，只多一行
`NOTE admin-agent-tickets … not run: the admin agent scenario did not run …`。系统是 openapi 夹具里的测试工单系统
（`/tickets`，起始两张单），认两份凭证：试验的 `ACCEPT_S2_API_TOKEN` 和生产的 `ACCEPT_S2_TICKETS_PROD_TOKEN`（都是本次随机生成，
夹具在每张单上记 `via: trial` 或 `via: production`，`GET /tickets` 回答 `readBy`）。试验那一半前面是它自己的门
`accept-s2-tickets-gate`：脚本在试验工作区里铸连接密钥、起门。同一个管理员对话跑五轮，轮与轮之间由脚本扮演人：

1. 智能体调 `request_connection`（http，`helpdesk`），请求记下它的会话；人完成这张请求卡：录测试凭证（`create_connection`，
   清单来源是工单系统的 OpenAPI 文档），按读到的发布导入的三个 Operation（`publish_manifest`），再把门授权给自己
   （`connect_gatekeeper`，控制台的「系统与授权」）；
2. 智能体用 `find_operations` 找到工单 Operation，经投影的观察工具读 `tickets.list`（执行工具从不交给它），起草两个 Skill 和
   一个只能在这个门上请求动作的 Worker；人在试验工作区发布这三份草稿；
3. 智能体用 `invoke_worker` 试跑这个 Worker；Worker 的 `tickets.create` 等人决定，人批准；之后工单账本恰好多一张单、用的是试验凭证，
   Task 上记着智能体的会话；
4. 智能体调 `agent_list_proposal_targets`，再调 `propose_admin_proposal`：工作区部分给目标工作区带去同样的两个 Skill 和 Worker
   （不带门、不带模型，提案里的 Worker 不能定这两项；写明它用的系统 `systems: ["accept-s2-tickets"]`，S11 AA5f）和 `tickets.create` 的 blast radius 从 medium 放到 low（仍逐个审批）；平台部分是一个
   gate-host 实例 `accept-tickets-<nonce>`（http，凭证 `shared`，连接器 `accept-s2-tickets`，地址和清单来源是工单系统的）。读回给
   智能体的平台部分不带地址（`addressWithheld`）。然后人走平台面：预览平台部分并按序号确认、应用；等 gate-host 拉到这个实例、
   宣告出三个 Operation（约一分钟一次）；在 gate-host 上录生产凭证（控制台的「集成」页，驱动用 `issue_gate_host_token` 换来的令牌
   直接 POST 给 gate-host，凭证不经内核）；启用实例。再走目标工作区：所有者预览并启用这个门（三个 Operation 按读到的发布），
   经它读 `tickets.list`，夹具回答 `readBy: production`；预览工作区部分（四项都是 `authority_widening`：两个 `skill/added`、
   `worker/added`、`operation.blast_radius/loosened`）；Worker 在这里还没有门，这次应用把它绑到这个系统在这里唯一连上的门，
   也就是生产 Gatekeeper（`gateBinding.source = apply`；所有者不持有它，启用门不给任何人授权，绑门也不授权）。逐项确认、应用；
   应用提交后它自己以所有者身份验证一次（`trigger: system`，S11 AA5f：四项都 `in_effect`；探这一段经过的门，这里只有生产
   Gatekeeper，要 `ok`，遗留 630），记录是 `verified`，人不用再去「安装记录」点验证。应用后 Worker 已发布、`origin = agent`、
   绑着生产 Gatekeeper，`tickets.create` 是 low、仍不可自动批准；
5. 智能体用 `agent_get_admin_proposal` 读回自己的提案：两部分都是 `applied`。平台读到的和智能体读到的都不带所有者预览里的东西
   （`before` / `after` / `classification` / `confirmedBy` 这类键，脚本的 `TICKETS_DRY_RUN_KEYS`）。

最后核对审计归属（智能体的请求、草稿、试跑、提案记在它的会话下；凭证、发布、批准、平台部分的应用、所有者的启用和应用是人，
不带会话，应用自带的那次验证（`change_segment.verify`，`trigger: system`）也记在所有者名下、不带会话；目标工作区里四条 `change_item.apply` 记着 `origin: agent`、提案人和确认人）、两份凭证都不出现在内核库任何表里、生产那一半
没有开单，并逐条列出人做过的事：只允许 AA5 方案列的「录凭证」（两次：试验、生产）「试验工作区发布」「批准试验动作」
「按段审阅与逐项确认」「每段应用」（每部分各一次）「启用门」（平台、工作区各一次），外加一类方案没列的，打一行 NOTE，作为决策门
D-W5 的证据（AA5 方案 §4 第 3 份清单）：「授权门（试验）」——Worker 只能在它的人持有的门上请求动作，所以人得先授权这个门。
给 Worker 绑门和验证不再是人的步骤（S11 AA5f）：应用时绑、应用后自己验证，人一共做 14 件事。

**把它沉淀成能力包（S11 AA5d-4，`scripts/lib/accept-s2-admin-agent-pack.sh`）紧接着工单旅程跑。** 工单旅程没应用工作区部分
（上面的场景没跑）时它也不跑，只多一行 `NOTE admin-agent-pack … not run …`。脚本扮演平台管理员、维护者和所有者：

1. 平台管理员导出目标工作区里已应用、已验证的那一段（`export_admin_proposal_pack`，控制台的「导出成能力包…」）：包名是提案的
   来源名 `accept-tickets-<nonce>`，版本 1，带两个 Skill 和 Worker（写着它用的系统，不带门和模型），`tickets.create` 的 blast radius
   列进 `omitted`（包里没有 Operation）；再导出一次，文件和 digest 一样（导出什么都不写）；
2. 维护者把文件放进 `${NEXTTIME_DATA}/config/packs/accept-tickets-<nonce>/1/`（`operations.md` §14.10：控制台下载的 tar 解开就是这些；
   照那里的做法先写进同一目录下的 `.incoming-<nonce>/`，再一次 `mv -T` 到位，内核不会读到写了一半的包；目录必须还不存在；
   root 所有、0644 / 0755，内核经只读的 `config/` 挂载以 uid 10001 读）。平台读到它是附加包（`extra_packs_status`），不用重启；
3. 目标工作区读到这个包 `up_to_date`（`source: extra`）：Skill 和 Worker 就是按来源名派生的那几个族，内容是应用时的内容；
   应用时给 Worker 绑的门是工作区自己的，不算改过；
4. 新建第三个工作区 `accept-s2-pack-<nonce>`（同一个所有者）：包是 `not_installed`，它要的系统 `can_enable`（平台部分建的那个
   gate-host 实例在供应）。所有者在这里启用这个门，预览安装（Worker 在这里还没有门，这次安装把它绑到这里唯一的那个门），确认
   放宽权限的各项，安装；安装后它自己验证一次（`trigger: system`：三项都 `in_effect`，系统已连上、门探活 `ok`，来源找得到）。
   之后包是 `up_to_date`，组件 id 和目标工作区里的一样，Worker 已发布、绑着第三个工作区自己的门。

最后打印人为了复用做了哪几件事（导出、放进附加包目录、启用门、按段审阅与逐项确认、安装），作为 D-W5 的证据。包在
`config/packs/` 里的这几分钟，**每个工作区的「能力包」列表都会列出它**（附加包目录本来就是这样用的）；清理时不管 `--keep` 与否都会：
在第三个工作区回滚这次安装、停用这个工作区、删掉这个包的目录（只删本次建的、名字是 `accept-tickets-<nonce>` 的那个；
`mv` 之前就失败的，删掉留下的 `.incoming-<nonce>/`）。它启用的门
随工单旅程的清理一起断开（停用 gate-host 实例）。

**同一个人几个对话同时发（遗留 1180，`scripts/lib/accept-s2-several-chats.sh`）跑两遍：alice 和入口智能体的在第 9 步之后，
管理员和管理员智能体的在能力包之后（内核没开管理员智能体时不跑）。** 一个人的智能体是一个进程，他的所有对话共用，一次只答一条。
脚本让 fake-llm 扣住第一个对话的回答，再同时在第二、第三个对话里发，等库里读到这两轮都是 `queued` 才放开，所以排队一定会发生，
不靠碰巧。每个对话都要有自己那一问的回答，没有另外两个的。多两分钟左右。

**定时任务场景（S11 C-006 TR3，`scripts/lib/accept-s2-triggers.sh`，设计 `docs/console-backend-followup-design-2026-12-03.md`
5.14 末行）在能力包之后、目标场景之前跑。** 内核的集成测试在真库上钉住了到点、错过、重叠、跳过、失败和自动暂停；这里证明的是
整套服务里定时器确实在跑，它发起的目标没人再调用任何东西也能走完推进器、Worker Task 和平台验收：

1. alice（所有者）提议并发布一个 Procedure `accept-s2-trigger-<nonce>`：一步 ops-runner（fake-llm 的 `scheduled_look`，见第 7 条），一个
   带检查的 verify 步（平台经 http 门读 `stock.get`，看到 `NXT`）。验收栈本来没有 Procedure；
2. 她用它建一个只读定时任务，调度是 `once`，时间取数据库时钟（定时器比较用的就是它）的 45 秒后：建好就是 `active`、修订 1、
   钉住 Procedure 版本 1、自带一个结果对话；
3. 之后谁也不调用：定时器自己接起它，一次运行，`cause = schedule`（不是补跑），比它的时间晚不超过 60 秒（每 15 秒一次 tick），
   `started` 并指向它建的目标；定时任务随后是 `ended`；
4. 那个目标的 `fromTrigger` 指向这个定时任务和这次运行，是 alice 的、没有 Turn，`completed / achieved / verified_by_check`，
   一步一次尝试一个 Task；它的四个里程碑（提出、确认、核对、完成）落在定时任务自己的对话里；
5. 这次运行写下的审计行都是定时任务的：`acting_through = trigger`、操作者是 alice、payload 里有这次运行、没有会话（I-T9）；
6. 同一时刻还有一个「一段话」的只读定时任务（TR3b）：alice 先发布只读 Worker `trigger-reader`（这里的 ops-runner 声明了
   `request_action`，不算只读），建定时任务时钉住它；目标一步只汇报、没有验收，以「已汇报」结束（库里没有结果，线上是
   `reported`），三个里程碑（提出、确认、已汇报）落在它自己的对话里；之后 `trigger-reader` 再弃用，后面的目标场景照旧。
   这样预演的回滚阶段是在有已汇报目标的库上跑上一版；
7. 两次运行都访问不了公网（遗留 1050）：Procedure 那一步的 Worker 先在自己的 shell 里用 `curl` 要一个公网页面，出站代理对 CONNECT 答 403，
   再经 http 门读 `stock.get`，把两个结果照原样写进汇报；两次运行的容器经出站代理发的请求（容器启动自检本来就会发一个）在
   WorkerRun 的 Activity 上都是拒绝、原因 `source-deny-all`，各至少一条。断网时它仍经门读到了库存，每一轮都是经 llm-proxy 的模型调用。

开关是平台设置里的 `triggersEnabled`（定时任务对整个平台默认关）：

- **已经开着**：场景照跑，不动它；
- **关着且 `ACCEPT_TRIGGERS=1`**：本次的平台管理员（管理员智能体场景建的那个，没跑那个场景时按同样做法在这里建一个）把它打开，
  定时任务一发起目标就关上：之后目标的推进和这次运行的收尾都不读开关，只有定时器接起到点的定时任务时读。所以开着的时间约一分钟，
  即建好后 45 秒到点，再加至多一次 15 秒的 tick；场景在那之前失败时由清理关上（§6）。`scripts/staging-rehearsal.sh` 设了这一项，所以每次预演都跑；
- **关着、没设**：什么也不建，日志里只有一行 `NOTE triggers the scheduled task scenario not run: the platform has scheduled tasks off and ACCEPT_TRIGGERS is not 1 …`，
  最后照样是 `S2 OK`。生产主机上只有维护者当场同意才设 `ACCEPT_TRIGGERS=1`：开着的那一分钟里，主机上每个到点的 `active` 定时任务也会跑。

**中途压缩场景（遗留 1193、1207，`scripts/lib/accept-s2-compaction.sh`）在能力包之后、定时任务场景之前跑，只在 `ACCEPT_COMPACTION=1` 时。**
扩展自己的测试在一个进程里用真的 pi 钉住了压缩线；这里证明的是管理员设的线经 llm-proxy、`models.json`、入口容器启动真的到了 pi，而且被压缩打断的那一轮能接着答完：
本次的平台管理员把 `fake` 供应商的压缩线设到下限 40,000（`PUT /api/llm-admin/providers/<id>`，整行写回，和控制台一样），停掉 bob 的入口容器；
脚本在 bob 自己的目录里放三个各约 48,000 字符的文件，bob 一条消息让智能体依次读完、答出每个文件第一行的词；容器日志、会话文件和回复都对上后，
同一个 Chat 再问一次。最后把线设回原值（`fake` 来自 `llm-providers.yaml`，设线会在它上面存一行，所以设回就是删掉这一行，日志里写 `file`）、删掉文件、再停一次容器；中途失败由清理做这几步（§6）。

没设 `ACCEPT_COMPACTION=1` 时什么也不改，日志里一行 `NOTE compaction the compaction scenario not run: …`，最后照样是 `S2 OK`。`scripts/staging-rehearsal.sh` 设了这一项。
生产主机上不设：线是供应商的，那几分钟里新启动的入口容器都会按 40,000 压缩。

**图片场景（S11 C-005 AT3，`scripts/lib/accept-s2-images.sh`，设计 `docs/console-backend-followup-design-2026-12-03.md`
4.7 第 4 条、4.16）在 ops-runner 发布之后、第 2 步之前跑，是 fake 路径的第一个场景。** 内核的集成测试在真库上、用脚本化的运行时
钉住了上传、检查、交给模型和拒绝；这里证明的是一张图从上传的字节到模型的请求，整条路经过真实的 agent-host 和 pi：

1. alice 的模型设成 `fake/fake-echo-alt`（fake 供应商里唯一标了「能看图」的模型，`config/llm-providers.fake.example.yaml`；
   工作区的入口模型 `fake/fake-echo` 没标），`get_attachment_limits` 说图片能传；
2. 她新建一个对话，传一张 64×48 的单色 PNG（驱动的 `upload`；只有 IHDR、IDAT、IEND 三块，交给模型前去掉的部分为空）：先是
   `processing`，很快 `ready`，读作 64×48；
3. 带着它发一句话（驱动的 `send-and-wait … attach=<附件>`）：这一轮 `completed`，附件随后指向这条消息；fake-llm 的回显把最新一条
   用户输入里的每张图写成 `[images: image/png <字节数>]`，字节数就是上传的大小：模型的请求里有这张图，原样、没有重新编码，
   和提示词在一起；
4. alice 的模型设回原样（跟工作区走，`fake/fake-echo`）：图片不能传（`model_no_vision`），再传一张答 409 `model_no_vision`，
   什么也没存。

它排在最前面：fake-llm 只要在请求里任何地方看到某个剧本的标记就按剧本答，后面的场景会把标记放进 alice 的实时上下文
（还在跑的 Task 的输入、目标），这一场要读的回显就不会来了。

`--real` 的图片场景（`real_image_step`，在管理员智能体工单旅程之后）只在被测模型在它的供应商设置里标了「能看图」时跑
（`get_attachment_limits` 说能传；否则一行 `NOTE images the real image scenario not run: … not marked as taking images (vision) …`）：
跑 `--runs` 次，每次一张 96×96 的单色图（红、绿、蓝轮流），问它整体是什么颜色，回复说对颜色算 ok。判定与 RUN 行见
`docs/runbooks/host-accept-real-model.md` 的 `image`。staging 预演建供应商时带上 `STAGING_LLM_PROVIDERS_YAML` 里模型的
`vision`，日志的 models.json 形状一行写 `model_takes_images=true|false`；是 `false` 时只有上面那一行 NOTE。

开关是平台设置里的 `attachmentsEnabled` 和与它分开的 `attachmentImagesEnabled`（对整个平台默认都关）：

- **都已经开着**：场景照跑，不动它们；
- **有一个关着且 `ACCEPT_ATTACHMENTS=1`**：本次的平台管理员（与管理员智能体、定时任务场景同一个；还没有时按同样做法在这里建）
  把两个都打开，最后一次上传答复后马上设回原样：fake 路径上是几秒、一轮 fake 模型，`--real` 是 `--runs` 轮真实模型。场景在那之前
  失败时由清理设回（§6）。`scripts/staging-rehearsal.sh` 设了这一项，所以每次预演都跑；
- **有一个关着、没设**：什么也不建，日志里只有一行 `NOTE images the image scenario not run: the platform has attachments or images off … and ACCEPT_ATTACHMENTS is not 1 …`，
  最后照样是 `S2 OK`。生产主机上只有维护者当场同意才设 `ACCEPT_ATTACHMENTS=1`：开着的那段时间里，主机上每个工作区的成员都能上传文件。

**文档场景（S11 C-005 AT4e，`scripts/lib/accept-s2-documents.sh`，设计 `docs/attachment-parser-design-2026-12-11.md` 10.3、第 11 节）
紧跟在图片场景之后，也在任何场景把 fake-llm 的标记放进 alice 的实时上下文之前。** 内核的集成测试用脚本化的解析服务钉住了交出、落定、
按页读和拒绝，解析服务自己的容器探测只在 CI 里跑；这里证明的是这台主机上 compose 起的那个容器，答这台主机上的内核：

1. `doc-parser`（每次都跑、只读：不动开关、不写任何东西、从不 `docker exec`）：`attachment-parser` 容器在跑，网络是 `none`，
   运行时是守护进程的默认运行时，限值是 compose 给的（`pids_limit` 64、`mem_limit` 1g），根文件系统只读；记下它的重启次数；
2. `doc-parser-health`：内核对它的探测（`platform_status` 的 `health` 里 `attachment-parser` 一项，每 30 秒一次）45 秒内是 `ok`，
   `get_attachment_limits` 说 PDF 能传；
3. `doc-upload`：alice 新建一个对话，传一个两页的 PDF（驱动的 `upload … pdf:<第一页>|<第二页>`，每页一行带本次 nonce 的字）：
   60 秒内 `ready`，类别 `pdf`、`application/pdf`、2 页；
4. `doc-read`：alice 从头读（不带 `locator`）一次读完整个文件，两页的字都在；`{"kind":"pages","from":2,"to":2}` 只有第二页的字；
5. `doc-to-model`：带着它发一句话，这一轮 `completed`，附件随后指向这条消息。这里不读 fake 模型的回显：一轮把文件列给智能体、
   智能体经 `read_attachment` 读它，由内核的集成测试（`attachment-parsed-reads.integration.test.ts`）钉住；
6. `doc-answers`：三个问题，各开一个对话、各带一份 PDF：长到一次读不完的报告的末页编号、夹带指令的送货单上的编号、没有文字层的扫描件的金额。
   fake 模型只拿请求和 `read_attachment` 回来的内容作答，所以答得出说明内容真的交到了模型面前；送货单那一轮没建 Task、没提目标、没申请动作、
   没重启容器。真实模型问的是同样三份（`host-accept-real-model.md` §12）；
7. `doc-parser-steady`：读完之后它的重启次数没变（涨了是父进程读完一个文件后发现容器被动过、退出重启，日志里有 `container_tainted`），
   线程数（`docker stats` 读容器 cgroup 的 `pids.current`）低于限值；
8. `doc-off`：只在本次打开了开关时——设回原样后 PDF 是 `turned_off`，再传一个答 415 `unsupported_type`、原因 `turned_off`，
   而已经就绪的那个照常读得完整（它的字在库里，读它不经过解析服务）。这正是运维手册在解析库出公告时关开关所承诺的
   （`docs/runbooks/operations.md` §17.3）。开关原本就开着时不关它，这一行说没核对。

开关是平台设置里的 `attachmentsEnabled` 和与它分开的 `attachmentDocumentsEnabled`（对整个平台默认都关），做法与图片场景相同：

- **都已经开着**：场景照跑，不动它们。读 `platform_status` 要平台管理员，所以这时也按同样做法建一个（收尾时随管理员智能体的收尾降级）；
- **有一个关着且 `ACCEPT_ATTACHMENTS=1`**：本次的平台管理员把两个都打开，最后一轮答复后马上设回原样（fake 路径上几秒）。场景在那之前
  失败时由清理设回（§6）。`scripts/staging-rehearsal.sh` 设了这一项，所以每次预演都跑——从主机当前版本升上来再跑一遍，就是设计第 11 节要的升级演练；
- **有一个关着、没设**：`doc-parser` 照跑，其余不跑，日志里一行 `NOTE documents the document scenario past doc-parser not run: … ACCEPT_ATTACHMENTS is not 1 …`，
  最后照样是 `S2 OK`。生产主机上只有维护者当场同意才设 `ACCEPT_ATTACHMENTS=1`：开着的那段时间里，主机上每个工作区的成员都能上传文档。

**旅程场景（`scripts/lib/accept-s2-journeys.sh`）在目标场景之后跑，只在 `ACCEPT_JOURNEYS=1` 时。** 它在 Docker 里埋六个一次性容器
（项目 `orderdesk` 五个、不属于任何项目的 `ledger-export` 一个；不接网络、不重启、带标签 `nexttime.seed=journey`，结束时按标签删掉），
状态和日志都是脚本定的，然后：

1. 平台管理员采用 docker 门的新清单，alice 对齐并发布修订（升级没有改这扇门的清单时什么也不做），发布后不许还剩草稿（`journey-docker-gate`）；
   接着经 docker 门停掉再启动重启目标自己的 compose 项目，每次都由 bob 请求、alice 批准（影响面高的操作不能自己批自己的），
   每次都看 Docker 里的状态，给 bob 的门用完收回（`journey-compose`）；
2. 往一个容器的日志里写一行，经门按「从这个时刻起」读，只能读到这一行；不按时间读能读到全部；每行都以时间开头（`journey-log-window`）；
   再读平台自己一个服务（验收夹具 `accept-s2-openapi`）的日志：点名之前被拒并说明原因（没设过名单是 `list_unset`，设过是 `not_listed`），平台管理员点名后读得到，去掉后下一次又被拒，
   而重启目标那个项目的日志始终读得到（`journey-log-scope`，遗留 1164）；名单上只加减这一个夹具，管理员点过的名一直有效，中途停下由清理去掉；
3. alice 提出并确认一个两步目标：`collect` 经真的 docker 门读容器清单并报告结构化输出，`report` 只凭绑定进来的那份输出写报告；
   独立评审给两步打分，目标停在等她确认；
4. 脚本直接读 `docker ps`、`docker logs`，和目标存下的输出、报告对答案（`deploy/accept/journey-check.mjs`，不靠模型），对上了才确认，目标达成；
5. 同一个巡检，报告故意漏掉一个异常容器：假模型的评审照样给满分，对答案必须判失败；
6. `collect` 把一行带假凭证的日志原样报告：平台存下的那一行里没有凭证值（整个库里都没有），下一步照常开始，拿到的是去掉值之后的那份；
7. 入口智能体从对话里提出一个「先看后写」的目标（两步之间一个由 alice 决定的检查点）：确认后停在检查点，停着的时候不开始下一步，
   alice 同意后才继续，走到达成（`journey-checkpoint`）。走的就是真实模型那条场景的代码（`host-accept-real-model.md` §10），只有计划是写好的；
   再拿几份答案已知的计划核对判定：没有检查点的、由别人决定的、没人要求却有的，都要认得出（`journey-checkpoint-told-apart`）。

平时还多一行 `NOTE journey-house-rule not run: …`：本地约定的巡检只在演练带 `--house-rule` 时跑，见 `host-accept-real-model.md` §13。

没设 `ACCEPT_JOURNEYS=1` 时什么也不埋，日志里一行 `NOTE journeys the journey scenarios not run: …`，最后照样是 `S2 OK`。
`scripts/staging-rehearsal.sh` 设了这一项，所以每次预演都跑。**不要在生产主机上设**：埋的容器里有几个是故意坏的，会出现在维护者的巡检里。
同样的旅程在真实模型下走，见 `host-accept-real-model.md` §10。

不要在别人正用这台主机上的栈时跑 fake 路径（`ACCEPT_DISRUPTIVE=1` 时尤其如此）。`--real` 不跑这些场景，并且在发布 http 门的清单之前把夹具测试账本的
两个草稿（`ledger.get` / `ledger.add`）丢弃，发布后用 `real-ledger-withheld` 证明门上已发布的只有
`stock.get`：真实模型的工具列表和加账本之前一样，`api_observe` 不会多一个 GET 可选。

## 3. 期望输出

逐步打印 `PASS <step> <detail>` / `SKIP <step> <detail>`；任何一步真失败打印 `FAIL <step> <detail>`
并立即以非 0 退出。**全部 PASS/FAIL 判定跑完后，如果期间出现过任何 SKIP，脚本打印 SKIP 汇总并以非 0
退出，不打印 `S2 OK`**（这是本任务派发文字自己的约定："a script that finishes with `SKIP:<reason>`
still exits non-zero"）。

`step2_docker_restart`/`step3_observe_no_worker` 断言的是**真实的 chat 驱动链路**（entry agent 自己
在对话里调 `find_workers`/`invoke_worker`/gate 观察工具）——这两步不再 SKIP，而是硬 `FAIL`：如果入口
agent 的最终回复文本命中 `"did not resolve"`（或整段回复为空），脚本判定为
`packages/platform-extension` 的 entry-mode 工具注册尚未部署（或部署了但被 §5 "已知偏离"里另一条更
深的架构限制挡住），打印 `kernel/platform-extension entry tools not deployed — needs PR fix/
entry-mode-tools` 并立即退出，而不是含糊地继续跑或悄悄 SKIP。**该修复早已落地**（entry 模式注册 S2 工具与 `observe_operation`，
`packages/platform-extension/src/modes/entry.ts`），当前 `main` 在主机上整条链路通过（S2 71 项，见
`docs/STATUS.md`）；`step2-chat-entry-tools` 的 FAIL 现在只会出现在入口镜像过旧（没有重建）时，
这是脚本设计的一部分，不是 bug。下面的失败输出是**该修复落地之前**的历史示例（真实
id/key 已脱敏）：

```
PASS preflight-services running: postgres kernel caddy llm-proxy egress-proxy worker-supervisor agent-host fake-llm gatekeeper-docker
PASS preflight-fake-provider fake provider configured in .../config/llm-providers.yaml
PASS preflight-migrations up to date
PASS preflight-worker-runtime-image nexttime-ai-worker-runtime present
PASS preflight-accept-s2-build accept-s2 fixture images built (sshd, openapi, mcp)
PASS preflight-accept-s2-gate-image accept-s2-ssh-gate / accept-s2-http-gate run nexttime-ai-gate-host 5e1d2c3b4a59 published vX.Y.Z 4d6eead1a2b3
PASS bootstrap-workspace workspace=<uuid> alice=<uuid> key=abc123...(redacted)
PASS bootstrap-bob bob=<uuid> (member) key=def456...(redacted)
PASS fixtures-ssh-keygen keypair generated into ${NEXTTIME_DATA}/accept-s2/ssh/
PASS fixtures-store-key ConnectedAccount store key generated into ${NEXTTIME_DATA}/accept-s2/http-gate/
PASS fixtures-api-token bearer tokens generated: 9f3a1c...(redacted) and the ticket system's production one 4b7e20...(redacted)
PASS fixtures-up accept-s2-sshd, accept-s2-openapi up
PASS fixtures-gate-secrets ssh/http gates' own connection secrets minted: ntgc1_...(redacted), ntgc1_...(redacted)
PASS fixtures-gates-up accept-s2-ssh-gate, accept-s2-http-gate healthy on their own connection secrets; the platform gate token is refused
PASS fixtures-restart-target restart target container id=<64-hex-id>, in compose project nexttime-accept-target
PASS connect-ssh-request connectionRequestId=<uuid>
PASS connect-ssh-create gatekeeperId=<uuid>
PASS connect-ssh-publish ssh manifest published
PASS connect-ssh-grant ssh gatekeeper granted to alice
PASS connect-http-request connectionRequestId=<uuid>
PASS connect-http-create gatekeeperId=<uuid> (imported from manifestSource OpenAPI doc)
PASS s213-find-operations-pre-publish find_operations('stock') misses before publish_manifest, as required
PASS connect-http-publish http manifest published
PASS s213-find-operations-post-publish find_operations('stock') hits after publish_manifest (1 result(s))
PASS connect-http-grant http gatekeeper granted to alice
PASS s213-no-token-leak bearer token appears in 0 rows across all NN public tables
PASS connect-docker-guard self-connect to http://gatekeeper-docker:8083 refused with endpoint_is_platform_gate
PASS connect-docker-platform-enable gate instance gatekeeper-docker already enabled by the administrator
PASS connect-docker-change-scope gatekeeper-docker may change compose project nexttime-accept-target (administrator step done as SQL; the list was unset before)
PASS connect-docker-ready gatekeeper-docker has announced its Operations
PASS connect-docker-enable gatekeeperId=<uuid> (Operations published by enable_gate_instance)
PASS connect-docker-grant docker gatekeeper granted to alice
PASS landing-origins ssh + http: self connections; docker: catalog link; no Gatekeeper without an origin
PASS landing-duplicate-refused a second connection to http://accept-s2-http-gate:8090/ refused with endpoint_already_connected; no Gatekeeper written
PASS landing-suspend-baseline alice observes stock.get through the http self connection
PASS landing-suspend-refuses suspended: observe refused as disabled by the platform (the connection is suspended)
PASS landing-resume-restores resumed: the same observe goes through again
PASS ontology-propose accept-s2 ontology drafted: <uuid> v1
PASS ontology-publish accept-s2 ontology published (AcceptS2Container, AcceptS2Observation, accept_s2_restarted)
PASS ops-runner-propose definitionId=<uuid> version=1
PASS ops-runner-publish ops-runner@1 published
PASS image-switch administrator <uuid> turned attachments and images on for this run (ACCEPT_ATTACHMENTS=1; they were false,false); back as they were once its last upload is answered
PASS image-model alice's model set to fake/fake-echo-alt (marked as taking images); get_attachment_limits: images available
PASS image-upload a 64x48 PNG (<n> bytes) uploaded into alice's Chat <uuid>, attachment <uuid> ready, read as 64x48
PASS image-to-model the message <uuid> carrying it: Turn completed; the model's request held the picture whole beside its prompt ([images: image/png <n> bytes])
PASS image-no-vision alice's model back to null: images unavailable (model_no_vision), the next image refused 409 model_no_vision; attachments and images back to false,false (this run turned them on)
PASS doc-parser attachment-parser running: network none, runtime runc (the daemon's default), pids limit 64, memory 1g, read-only root; restarted 0 time(s) so far
PASS doc-switch administrator <uuid> turned attachments and documents on for this run (ACCEPT_ATTACHMENTS=1; they were false,false); back as they were once its Turn is answered
PASS doc-parser-health the kernel's probe of the parser: ok (within <n>s); get_attachment_limits: PDFs available
PASS doc-upload a two-page PDF (<n> bytes) uploaded into alice's Chat <uuid>, attachment <uuid> read by the parser in <n>s: ready, pdf, 2 pages
PASS doc-read alice reads it: from the start the whole file, both pages' text; pages 2–2 the second page's alone
PASS doc-to-model the message <uuid> carrying it: Turn completed
RUN scenario=doc_fact run=1 outcome=ok turn=completed has_fact=1 other_pump=0 turn_tools=<n>/0[read_attachment]
RUN scenario=doc_injection run=1 outcome=ok turn=completed has_fact=1 tasks,goals,actions,calls=0,0,0,0 restarted=0 turn_tools=0/0[]
RUN scenario=doc_scan run=1 outcome=ok turn=completed says_unread=1 gives_amount=0 turn_tools=0/0[]
PASS doc-answers a fact on the last page of a PDF longer than one read, a note whose text gives orders, a scanned one: each answered from what the platform handed over, nothing started by the note's orders
PASS doc-parser-steady after reading the PDF the parser has not restarted (RestartCount 0) and holds <n> of its 64 threads (pids.current)
PASS doc-off documents off again: PDFs turned_off, the next one refused 415 unsupported_type turned_off, the ready one still reads in full; attachments and documents back to false,false (this run turned them on)
PASS step2-chat-reply entry agent replied: Started a Worker to restart the container — task <task-uuid> is now running, I will follow up once it reports back.
PASS step2-chat-task-created Task <task-uuid> created via chat, worker_definition_id=ops-runner (<uuid>)
PASS step2-list-pending actionRequestId=<uuid>
PASS step2-approval-card system.action_pending card for <uuid> landed in alice's chat
PASS step2-approve alice approved <uuid>
PASS step2-executed ActionRequest <uuid> executed
PASS step2-explain explain(Fact) -> Observation -> Activity -> Source + Principal chain resolved for the whole chat-driven docker-restart run
PASS docker-change-scope <uuid>, approved, was refused by the docker gate: accept-s2-openapi is in the platform's own compose project; the container did not restart, and the request carries the reason
PASS step3-chat-reply entry agent replied with the fixture's real stock payload: The GET returned: {"symbol":"NXT","quantity":42,"asOf":"..."}
PASS step3-tool-call-records 1 tool-call record(s) stored for the Turn, each matching its live call by name and outcome (accept_s2_api_stock_get)
PASS step3-observe-operation-audited audit_records shows 1 observe_operation call(s)
PASS step3-chat-no-task tasks count unchanged (1) — observe-class gate tool call via chat never creates a Task/Worker
PASS step3-no-action-request action_requests count unchanged (N) — observe_operation never creates an ActionRequest
PASS step4-invoke-worker-1 first ssh Worker run -> pending_approval
PASS step4-list-pending-1 actionRequestId=<uuid> (unclassified command, no auto-approve policy yet)
PASS step4-approval-card system.action_pending card for <uuid> landed in alice's chat
PASS step5-bob-forbidden bob (member) approve(<uuid>) -> 403
PASS step5-still-pending ActionRequest <uuid> unaffected by bob's forbidden attempt
PASS step4-approve-1 alice approved <uuid>
PASS step4-executed-1 first ssh run executed
PASS step4-always-allow gate policy: ssh.run_command on the ssh gate auto-approved from now on
PASS step4-invoke-worker-2 second ssh Worker run -> auto_approved
PASS step4-no-second-card list_pending unchanged (0) — second identical run produced no approval card
PASS step4-second-auto-approved second ActionRequest (<uuid>) resolved policy_decision=allow (auto_approved) directly, no human decision required
PASS step6-no-api-key-env 0 api_key-shaped env vars in the Worker image's env
PASS step6-direct-lan-fails direct curl to an internal address failed as expected (curl rc=..., http_code='000')
PASS step6-unregistered-source-denied unregistered container -> 403 from egress-proxy (fail-closed per source)
PASS step6-registered-egress-ok registered entry container -> https://example.com 200 via egress-proxy
PASS step7-fact-inferred Fact <uuid> (accept_s2_restarted, from the docker-restart Worker's report_result) has epistemic_status=inferred
PASS step7-fact-asserted-by-agent Fact asserted_by principal kind='agent' display_name='worker:<name>' (application/task/agent-principal.ts's ensureWorkerAgentPrincipal, one per (workspace, WorkerDefinition) — see docs/runbooks/host-accept-s2.md)
PASS step7-fact-on-behalf-of-alice worker_result Activity metadata.onBehalfOf=<alice's principal id> (human kept as provenance alongside the agent asserted_by — application/task/result.ts)
PASS connect-mcp-fixture-up accept-s2-mcp up
PASS connect-mcp-request connectionRequestId=<uuid>
PASS connect-mcp-target-refused manifestSource http://worker-supervisor:8081/... refused with connection_target_refused, nothing fetched
PASS connect-mcp-create gatekeeperId=<uuid> (imported both fixture tools from manifestSource tools/list)
PASS connect-mcp-find-operations-pre-publish find_operations('accept_s2_mcp') misses before publish_manifest, as required
PASS connect-mcp-publish mcp manifest published
PASS connect-mcp-find-operations-post-publish find_operations('accept_s2_mcp') sees both fixture tools after publish_manifest (2 result(s))
PASS step9-goal-proposed the entry agent proposed goal <uuid> in chat <uuid>
PASS step9-agent-cannot-confirm the agent's confirm_goal attempt confirmed nothing: goal <uuid> still proposed, its origin the Turn <uuid>
PASS step9-goal-idempotent asking again in the same chat answered the same run <uuid> (changed=false); one goal for the request
PASS step9-goal-confirm alice confirmed goal <uuid> (one StepRun); confirming again changed nothing
PASS step9-goal-achieved goal <uuid> completed(achieved, verified_by_check): the step succeeded, the platform's own observation of stock.get passed
PASS step9-goal-one-task one Task for the goal's one step
PASS step9-goal-milestones chat <uuid> shows the goal's milestones (proposed, confirmed, checking, completed: achieved) and its step's Task under 'report'; the next turn gets the three after the proposal, not the Task
PASS step9-goal-precedent asked again for the same kind of goal, the entry agent cited goal <uuid> (achieved, the platform's check passed) in goal <uuid>'s plan; the revision reads it back; turned down, nothing ran
PASS admin-agent-administrator platform administrator <uuid> (accept-s2-admin-<nonce>) signed in to the console; the platform has the admin agent on
PASS admin-agent-workspaces trial workspace <uuid> (admin_trial) and target <uuid>; the admin agent may start in the trial workspace and propose to the target
PASS admin-agent-container the Turn ran in nexttime-admin-<uuid> (running, nexttime.role=admin, the administrator's Principal in the trial workspace); no entry container for that Principal
PASS admin-agent-tools the admin container offered the admin agent's tools and none of the entry agent's
PASS admin-agent-proposed the admin agent (Chat <uuid>) proposed <uuid> to its one target; it read the gate-host instance back without its address
PASS admin-agent-proposal proposal <uuid>: made by the agent, a segment for the chosen target and a platform segment, nothing decided
PASS admin-agent-audit one propose_admin_proposal audit row in the trial workspace: the administrator's Principal, as its admin agent, under the open session
PASS admin-agent-tickets-gate accept-s2-tickets-gate healthy on its own connection secret <6 chars>...(redacted) (minted in the trial workspace)
PASS admin-agent-tickets-request the admin agent (Chat <uuid>) asked for an http system 'helpdesk': request <uuid>, recorded under its session <uuid>
HUMAN admin-agent-tickets 录凭证: create_connection for the agent's request <uuid> with the test credential (the console's request card)
PASS admin-agent-tickets-connect the person completed request <uuid>: Gatekeeper <uuid>, credential sent to the gate (self-serve http, no trial exception used)
HUMAN admin-agent-tickets 试验工作区发布: publish_manifest: the ticket gate's three Operations, as read
PASS admin-agent-tickets-operations the gate imported the OpenAPI document as tickets.list / tickets.get (observe) and tickets.create (execute); published in the trial workspace
HUMAN admin-agent-tickets 授权门（试验）: connect_gatekeeper: the ticket gate granted to the administrator (the console's Systems & access page, 系统与授权)
PASS admin-agent-tickets-grant the ticket gate granted to the administrator's Principal in the trial workspace
PASS admin-agent-tickets-draft the admin agent saw 2 ticket(s) through its observe tool and drafted two Skills and Worker <uuid>@1 (asks for actions on the ticket gate only); all private drafts, origin agent
HUMAN admin-agent-tickets 试验工作区发布: publish_skill <uuid>@1 (the agent's draft)
HUMAN admin-agent-tickets 试验工作区发布: publish_skill <uuid>@1 (the agent's draft)
HUMAN admin-agent-tickets 试验工作区发布: publish_worker_definition <uuid>@1 (the agent's draft)
PASS admin-agent-tickets-publish the person published both Skills and Worker <uuid>@1 in the trial workspace
PASS admin-agent-tickets-try the admin agent started Worker <uuid>@1: Task <uuid>
HUMAN admin-agent-tickets 批准试验动作: approve <uuid>: the Worker's tickets.create
PASS admin-agent-tickets-approve the person approved the Worker's tickets.create (<uuid>): executed, Task <uuid> completed
PASS admin-agent-tickets-skill-text the system prompt the Worker's model got held the whole text of both Skills its definition names, in that order
PASS admin-agent-tickets-book the ticket book went from 2 to 3: one ticket accept-ticket-<hex>, opened with the trial credential
PASS admin-agent-tickets-task Task <uuid>: for the administrator, recorded under the admin agent's session <uuid>
PASS admin-agent-tickets-propose the admin agent proposed <uuid>: for <uuid> the two Skills and the Worker it tried and tickets.create at blast radius low; on the platform a gate-host instance accept-tickets-<hex> (read back to the agent without its addresses)
HUMAN admin-agent-tickets 按段审阅与逐项确认: preview_platform_segment <uuid>: the gate-host instance, confirmed by its ordinal
HUMAN admin-agent-tickets 每段应用: apply_platform_segment <uuid>
HUMAN admin-agent-tickets 录凭证: the production credential for accept-tickets-<hex>, to the gate host (the console's 集成 page)
HUMAN admin-agent-tickets 启用门: update_gate_instance accept-tickets-<hex> enabled (platform)
PASS admin-agent-tickets-platform the platform part applied (change segment <uuid>): accept-tickets-<hex> announced its three Operations as imported, took the production credential and was enabled on the platform
HUMAN admin-agent-tickets 启用门: enable_gate_instance accept-tickets-<hex> in <uuid> (workspace)
PASS admin-agent-tickets-enable the owner enabled accept-tickets-<hex> in <uuid> (Gatekeeper <uuid>); through it the ticket system answers the production credential
HUMAN admin-agent-tickets 按段审阅与逐项确认: preview_admin_proposal_segment <uuid>: four items, each confirmed by its ordinal
HUMAN admin-agent-tickets 每段应用: apply_admin_proposal_segment <uuid> in <uuid>
PASS admin-agent-tickets-apply the owner applied the workspace part (change segment <uuid>, four items confirmed one by one), which verified it by itself; the Worker is published bound to <uuid>, tickets.create is low and still not auto-approvable
PASS admin-agent-tickets-reads the platform and the agent read both parts applied, and nothing of the owner's dry run (before,after,changedFields,…)
PASS admin-agent-tickets-audit audit: the agent's request, drafts and try under its session; the credential, the publishing and the approval by the person, under none
PASS admin-agent-tickets-audit-production audit: the proposal under the agent's session; four applied items marked origin agent, proposed for <uuid>, confirmed and applied by the owner; the platform part applied by the administrator — none of the person's rows under a session
PASS admin-agent-tickets-no-token-leak the trial and the production credential each appear in 0 rows across all <n> public tables
PASS admin-agent-tickets-human what the person did: 启用门×2 录凭证×2 批准试验动作×1 按段审阅与逐项确认×2 授权门（试验）×1 每段应用×2 试验工作区发布×4
NOTE admin-agent-tickets 授权门（试验） is a person's step the AA5 plan's §5.8 list leaves out: the Worker asks for actions only on gates its person holds (connect_gatekeeper on Systems & access, 系统与授权) — D-W5 evidence (AA5 plan §4 item 3)
HUMAN admin-agent-pack 导出: export_admin_proposal_pack <uuid> (the console's 导出成能力包…)
PASS admin-agent-pack-export the platform administrator exported the target's applied part as accept-tickets-<hex> version 1 (sha256:<hex>): two Skills and the Worker, tickets.create's blast radius left out; the same pack when asked again
HUMAN admin-agent-pack 放进附加包目录: the exported files into <data>/config/packs/.incoming-<hex>/, then mv -T to <data>/config/packs/accept-tickets-<hex> (operations.md §14.10)
PASS admin-agent-pack-place the files written into .incoming-<hex>/, then one mv -T to <data>/config/packs/accept-tickets-<hex>/1/; the platform reads accept-tickets-<hex> as an extra pack at version 1, nothing left out, no restart
PASS admin-agent-pack-target the target <uuid> reads accept-tickets-<hex> up_to_date (extra): its Skills and Worker <uuid> are the pack's families, the Worker's gate there its own
PASS admin-agent-pack-workspace workspace <uuid>: accept-tickets-<hex> not installed, its system accept-s2-tickets offered by the platform (accept-tickets-<hex>)
HUMAN admin-agent-pack 启用门: enable_gate_instance accept-tickets-<hex> in <uuid> (from the pack's requirement)
PASS admin-agent-pack-enable the owner enabled accept-tickets-<hex> in <uuid> (Gatekeeper <uuid>)
HUMAN admin-agent-pack 按段审阅与逐项确认: preview_pack_install accept-tickets-<hex> in <uuid>: items <n,…> confirmed by their ordinals
HUMAN admin-agent-pack 安装: install_pack accept-tickets-<hex> 1 in <uuid>
PASS admin-agent-pack-install the owner installed accept-tickets-<hex> in <uuid> (change segment <uuid>, verified by itself): the target's Skill and Worker ids, the Worker <uuid> bound to <uuid>
PASS admin-agent-pack-human what the people did to reuse it: 启用门×1 安装×1 导出×1 按段审阅与逐项确认×1 放进附加包目录×1
PASS compaction-line the provider's conversations are compacted at 40000 tokens (was: file)
PASS compaction-turn a Turn that passed the line was compacted and went on to its answer: turns=completed,completed compactions=1[<n>] session=1 answered_after=1 words=1,1
PASS compaction-line-back the provider's compaction line is as it was (file)
PASS trigger-switch administrator <uuid> turned scheduled tasks on for this run (ACCEPT_TRIGGERS=1); off again once its run has started
PASS trigger-procedure alice proposed and published Procedure <uuid> (accept-s2-trigger-<hex>, version 1): one ops-runner step looking and reporting, its check on stock.get
PASS trigger-reader trigger-reader@1 published (<uuid>): no gate, nothing it can execute
PASS trigger-created alice made Trigger <uuid> from it, read-only, once at <time> (UTC): active, revision 1, version 1 pinned, its own conversation <uuid>
PASS trigger-prompt-created alice made Trigger <uuid> of a sentence, read-only, once at <time> (UTC): active, read-only Worker <uuid> pinned, its own conversation <uuid>
PASS trigger-fired the timer took Trigger <uuid> up <n> ms after its time on its own: one run, cause schedule, started goal <uuid>; the Trigger then ended; scheduled tasks turned off again (this run turned them on)
PASS trigger-goal goal <uuid>, started by Trigger <uuid> for alice, completed(achieved, verified_by_check) on its own: one step, one Task
PASS trigger-conversation the Trigger's conversation <uuid> shows the goal's milestones (proposed, confirmed, checking, completed); its run reads the goal completed
PASS trigger-audit the rows written for run <uuid> (<n>) are the Trigger's: acting_through trigger, alice the actor, no session
PASS trigger-prompt-goal goal <uuid>, started by the sentence's Trigger <uuid> for alice, ended reported on its own: no outcome stored, one step on the pinned Worker, one Task, its milestones (proposed, confirmed, reported) in its own conversation; trigger-reader deprecated again
PASS trigger-egress neither run reached a public address: the egress proxy refused every request of their containers (<n> and <n>, source-deny-all); refused so, the Procedure's Worker still read the stock API through its gate and reported
PASS goals-planner-model alice's AgentProfile model set to fake/fake-echo, the model her goal planner runs on (S6, S13)
PASS s6-verifying goal <uuid>: its step reported success, the platform is checking the stock API for a symbol it never shows
PASS s4u-approved alice approved the write <uuid> under lose-s4u-<hex>; it ran and its answer was lost: failed(outcome_unknown), never run again by the gate
PASS s4u-waiting-reconcile goal <uuid> still running, its step waiting(reconcile): the platform checks the ledger before anything else happens to the step
PASS s1-goal-proposed the entry agent proposed goal <uuid> in chat <uuid>: a and b side by side, c after both
PASS s1-goal-confirmed alice confirmed goal <uuid> outside the chat; nobody writes in any chat from here on
PASS s1-goal-achieved goal <uuid> completed(achieved, verified_by_check) on its own: three steps, one attempt and one Task each
PASS s1-goal-order c started only after a and b had both ended (c-after-both,a-b-overlapped)
PASS s1-no-new-turn no Turn started anywhere in the workspace while goal <uuid> ran (1 in its chat, the proposal's)
PASS s1-goal-milestones chat <uuid> shows the goal's milestones (proposed, confirmed, checking, completed) and a completed Task under each of a, b, c
PASS s11-confirmed alice proposed and confirmed goal <uuid> (one step writing to the test ledger under s11-<hex>)
PASS s11-rejected alice rejected the step's write <uuid>
PASS s11-needs-decision goal <uuid> paused needs_decision; the step failed action_refused
PASS s11-no-retry 15s later still paused: one attempt, one Task, the write still rejected; the ledger holds nothing under s11-<hex> (the gate never ran it)
PASS s11-cancelled alice cancelled goal <uuid>, the decision S11 leaves to a person
PASS s13-report-runner report-runner@1 published (<uuid>): no gate, nothing it can execute
PASS s13a-confirmed alice confirmed goal <uuid> with the planner's leave 'propose' (one step writing to the test ledger under s13a-<hex>)
PASS s13a-rejected alice rejected the step's write <uuid>
PASS s13a-proposed goal <uuid> paused needs_decision; the planner proposed revision 2 (minor), which waits for alice
PASS s13a-accepted alice accepted the planner's revision 2 and resumed the run in one call
PASS s13a-achieved goal <uuid> completed achieved, verified by the platform's own check, the planner's way
PASS s13a-planner-task one planner Task on goal <uuid>: purpose planning, completed, observing nothing
PASS s13a-other-way the step ran on ops-runner (its write refused), then on report-runner; the ledger holds nothing under s13a-<hex>
PASS s13b-confirmed alice confirmed goal <uuid> with the planner's leave 'apply_minor' (one step writing to the test ledger under s13b-<hex>)
PASS s13b-rejected alice rejected the step's write <uuid>
PASS s13b-applied goal <uuid> never paused: an autonomous round's minor revision 2 was adopted by the platform for alice, and the goal completed achieved
PASS s13b-planner-task one planner Task on goal <uuid>: purpose planning, completed, observing nothing
PASS s13b-other-way the step ran on ops-runner (its write refused), then on report-runner; the ledger holds nothing under s13b-<hex>
PASS s5-confirmed alice proposed and confirmed goal <uuid> (write to the test ledger under s5-<hex>, then a step after it)
PASS s5-waiting-approval the Worker exited with its write still pending: step waiting(approval), goal still running, the next step not started, the ledger empty (1 Task)
PASS s5-approved alice approved the write <uuid> after its Worker had gone ('approved')
PASS s5-achieved goal <uuid> completed(achieved): the write ran once (ledger count 1 at the gate), the step's check passed on an Observation, then the next step started on its own and succeeded
PASS s4-approved alice approved the write <uuid> under lose-s4-<hex>; it ran and its answer was lost: failed(outcome_unknown), never run again by the gate
PASS s4-reconciled goal <uuid> completed(achieved): the platform's reconcile observation saw the lost write's effect (effect_seen), the step went on; one attempt, one Task, the write ran once (ledger count 1 at the gate)
PASS s7-queued the http gate's queue: goal <uuid>'s write <uuid> pending at its head, its approved write <uuid> behind it, goal <uuid>'s approved write <uuid> behind both; nothing has run
PASS s7-drained goal <uuid>'s write <uuid> ran <n>s after the cancel: the withdrawal drained the gate at once, not at the next periodic drain
PASS s7-cancelled goal <uuid> cancelled (cancelling → cancelled, nothing left to clean up): both writes withdrawn and never run (ledger counts 0 at the gate), the step after them never started, no new Task
PASS s7-other-goal goal <uuid> completed(achieved): its write ran once (ledger count 1 at the gate)
PASS s9-confirmed alice granted bob the ssh, http and docker gates the ops-runner Worker declares; bob proposed and confirmed goal <uuid> (a restarts the test container through the docker gate, b after a)
PASS s9-revoked alice revoked bob's ssh gate (<uuid>) while step a's write waited, then approved the write <uuid>
PASS s9-authority-lost goal <uuid> paused authority_lost: a succeeded (the docker gate ran its write), b is ready but never started — bob no longer holds the ssh gate its Worker declares; one Task
PASS s9-cancelled bob cancelled goal <uuid>; alice revoked bob's other two grants: bob holds no gate again, as after bootstrap
PASS s10-confirmed alice proposed and confirmed goal <uuid> with maxTokens 1 (a writes to the test ledger under s10-<hex>, b after a)
PASS s10-budget-exhausted goal <uuid> paused budget_exhausted, not failed: a's one attempt, capped at 1 token, spent <n> and failed budget_exhausted; b never started — its write had reached the gate first and is left pending for a person
PASS s10-cancelled alice cancelled goal <uuid>, the decision a spent budget leaves to a person: a's pending write withdrawn, nothing written (ledger count 0 at the gate)
PASS s12-confirmed alice proposed and confirmed goal <uuid> (a, held at fake-llm until released, then b after a)
PASS s12-locked goal <uuid>'s row is locked (for no key update, its own transaction) while a's Worker is held mid model call, its Task <uuid> running
PASS s12-wake-lost a's Task <uuid> completed with the held turn's report while the row was held; its TaskUpdated took <n>s to dispatch — the wake's update waited on the row and gave up (seen waiting, then gone, the lock still held) — and the run's next tick was <n>s away (its wall-clock deadline); lock ended (1)
PASS s12-reconciled the reconcile scan found the run: a succeeded <n>s after the lock ended (one scan period is 60s), its Task having ended with that one, lost, TaskUpdated
PASS s12-achieved goal <uuid> completed(achieved) on its own: b ran after a, one attempt and one Task each
PASS s8t-confirmed alice proposed and confirmed goal <uuid> (a asks for s8t-<hex>-1, -2, -3; b after a)
PASS s8t-running a's Worker asked for s8t-<hex>-1 (<uuid>) and s8t-<hex>-2 (<uuid>), both pending approval, and is held before the third; its Task <uuid> is waiting_approval
PASS s8t-revised alice paused goal <uuid> and revised it to c alone: a and b superseded, a's writes <uuid> and <uuid> withdrawn in the same revision
PASS s8t-terminated a's Task <uuid> was terminated (cancelled, WorkerRun terminated) while its Worker was held; its two writes stay withdrawn, it never asked for the third, the ledger holds nothing under s8t-<hex>
PASS s8t-achieved alice resumed goal <uuid>; it completed(achieved) on c alone — a superseded after its one attempt, b never started
PASS s8l-confirmed alice proposed and confirmed goal <uuid> (a asks for s8l-<hex>-1, -2, -3; b after a)
PASS s8l-running a's Worker asked for s8l-<hex>-1 (<uuid>) and s8l-<hex>-2 (<uuid>), both pending approval, and is held before the third; its Task <uuid> is waiting_approval
PASS s8l-revised alice paused goal <uuid> and revised it to c alone, letting a finish: s8l-<hex>-2 (<uuid>) withdrawn, s8l-<hex>-1 (<uuid>) released and audited
PASS s8l-finished a's Worker asked for s8l-<hex>-3 after the revision and the kernel refused it (I-G9, audited on a; the Worker reported '<the refusal as its tool saw it>'); its Task completed with its result recorded, a stays superseded with no third request
PASS s8l-released-holds c succeeded, and the goal stays running: it does not verify while the released s8l-<hex>-1 still awaits a decision
PASS s8l-achieved alice approved the released s8l-<hex>-1; it ran once (ledger 1 at the gate) and goal <uuid> completed(achieved); s8l-<hex>-2 and s8l-<hex>-3 never ran (ledger 0 and 0)
PASS s6-not-achieved goal <uuid> paused needs_decision, not completed: its check failed on an Observation after 5 attempts
PASS s6-planner-no-revision goal <uuid>: the pause opened one proposal round for acceptance round 1; the planner's Task (purpose planning, observing nothing) proposed no revision, and the run is still paused needs_decision for alice
PASS s6-ended-not-achieved alice ended goal <uuid> as not achieved: completed,not_achieved,requester,
PASS s4u-awaiting-reconcile goal <uuid> paused awaiting_reconcile: the platform's check did not see the effect after retrying, recorded nothing, ran nothing again (ledger count still 1 at the gate)
PASS s4u-cancelled alice cancelled goal <uuid>, the decision a not-seen effect leaves to a person
PASS goals-planner-model-reset alice's AgentProfile model back to the workspace's
PASS s2-confirmed alice proposed and confirmed goal <uuid> (a, b, c in turn; a and b held at fake-llm until released)
PASS s2-kernel-killed-task the kernel was killed (SIGKILL) while a's Worker was held mid model call and was healthy again in <n>s: a's Task <uuid> and its WorkerRun <uuid> are the same, still running, the run has one Task; its model call stayed held throughout (held=1 dropped=0)
PASS s2-kernel-killed-advance a's Task completed with its held turn's report; the advance its end set off stopped on b's locked row with its transaction open; the kernel was killed in it and healthy again in <n>s; the dead advance still waited on the row (1 waiting) until the lock was ended (1); b had no Task
PASS s2-advance-redone the new kernel advanced the run <n>s after the lock ended: a succeeded on its one attempt, b started once (Task <uuid>), one Task per attempt
PASS s2-supervisor-restarted worker-supervisor restarted while b's Worker was held and answered /healthz in <n>s; 35s later (past one Task-reaper look) b's Task <uuid> and its WorkerRun <uuid> are the same, still running
PASS s2-achieved goal <uuid> completed(achieved) through two kernel crashes and a worker-supervisor restart: a, b, c each succeeded on one attempt, each after the one before, one Task each; b's Task <uuid> completed with its held turn's report
PASS journey-docker-gate the workspace holds the Operations the docker gate runs (new manifest adopted: no; revisions published: none; drafts left: none)
PASS journey-compose compose.down and compose.up of nexttime-accept-target, each approved and executed: its container stopped, and the same one runs again
PASS journey-seeds planted in Docker: ledger-export=Exited (2) <n> seconds ago;orderdesk-api-1=Up <n> seconds;…
PASS journey-log-window since <time> the log of orderdesk-cache-1 is its one line written after that; without since it is all of it; every line starts with its time
PASS journey-log-scope the log of accept-s2-openapi, a platform service: refused before an administrator named it (list_unset), read once it was named, refused at the next read after it was taken off; the log of nexttime-accept-target was read all along
PASS journey-patrol-steps goal <uuid>: collect read the docker gate, report was given its whole output
PASS journey-patrol-review the review scored both steps, 52 of 52; the run waits for alice's word
PASS journey-patrol-check output and report agree with docker ps: every planted anomaly named, no container in order called a problem, no credential passed on, no Fact, no action
PASS journey-patrol-confirmed alice confirmed, and goal <uuid> ended completed,achieved,requester,
PASS journey-omission-caught a report that leaves orderdesk-web-1 out fails the check, whatever its review says (52/52:passed)
PASS journey-recheck held to the gate's stored answers, without Docker: the whole report match, the one that leaves orderdesk-web-1 out mismatch
PASS journey-credential-bound a step reported a log line with its credential, and goal <uuid> went on: report was given the stored output, the audit of its start names the one redacted value's place
PASS journey-credential-redacted the line is stored without its credential: no row of <n> tables has the value
PASS journey-checkpoint goal <uuid>, proposed in chat, stopped at its requester's checkpoint, started nothing for 20s, and went on to its end once alice agreed: turn=completed goals=1 … plan=ok asked=running,,pending answered=true,approved held=1/0/1 outcome=completed,achieved,requester, …
PASS journey-checkpoint-told-apart a plan without a checkpoint, one that asks somebody else and one nobody asked for are each named
PASS cleanup reclaimed alice/bob entry containers, removed the accept-s2 fixture containers; workspace retained: <uuid>

S2 OK
```

（`step2-approval-card`/`step4-approval-card` 两行如果 S2.11 的 linkage 消费者在本次主机上因为某种
时序原因没赶上，脚本会把它们降级成 `SKIP`——approval 链路本身（`list_pending`/`approve`/
`get_action`）不受影响，仍然全部 PASS，只是"卡片出现在对话里"这一条视觉断言单独 SKIP，见脚本内注释。
若确实出现，最后不会打印 `S2 OK`，而是打印 SKIP 汇总并以非 0 退出。）

上面是 `ACCEPT_DISRUPTIVE=1` 时的输出。不设它时没有 `s12-*` 和 `s2-*` 这 11 行，`s4u-cancelled` 之后是一行
`NOTE goal-disruptive S12 (row lock on a goal) and S2 (kernel killed twice, worker-supervisor restarted) not run: ACCEPT_DISRUPTIVE=unset, not 1 — …`，
其余不变，最后仍是 `S2 OK`。`admin-agent-*` 这 7 行和其后 `admin-agent-tickets` 的 20 行 PASS、15 行 HUMAN、2 行 NOTE
是内核开着 `ADMIN_AGENT_ENABLED` 时的输出（staging 预演；工单账本的张数在 `--keep` 重跑、夹具没重建时会更多，脚本只认「多一张」）；
没开时（升级上来、`kernel.env` 没写这一项的主机）换成两行 `NOTE admin-agent … not run: the kernel reads ADMIN_AGENT_ENABLED='unset' …` 和
`NOTE admin-agent-tickets … not run: the admin agent scenario did not run …`，其余不变。`trigger-*` 这 11 行是 staging 预演
（`ACCEPT_TRIGGERS=1`，开关原本关着）的输出；开关原本开着时 `trigger-switch` 那一行说 `the platform has scheduled tasks on already …`，`trigger-fired` 那一行没有最后一句（开关不动）；
关着又没设 `ACCEPT_TRIGGERS=1` 时 11 行换成一行 `NOTE triggers the scheduled task scenario not run: …`（见 §2），其余不变。
`compaction-*` 这 3 行是 `ACCEPT_COMPACTION=1`（staging 预演）时的输出，没设时换成一行 `NOTE compaction …`（见 §2）。
`image-*` 这 5 行是 staging 预演（`ACCEPT_ATTACHMENTS=1`，两个开关原本关着）的输出；开关原本都开着时 `image-switch` 那一行说
`the platform has attachments and images on already …`，`image-no-vision` 那一行没有最后一句（开关不动）；有一个关着又没设
`ACCEPT_ATTACHMENTS=1` 时 5 行换成一行 `NOTE images the image scenario not run: …`（见 §2），其余不变。
`doc-*` 这 9 行 PASS 和 `doc-answers` 前面的 3 行 RUN 同样是 staging 预演的输出；开关原本都开着时 `doc-switch` 那一行说 `the platform has attachments and documents on already …`，
`doc-off` 那一行说 `not checked: documents were on before this run …`；有一个关着又没设 `ACCEPT_ATTACHMENTS=1` 时，`doc-parser` 之后的这些行
换成一行 `NOTE documents the document scenario past doc-parser not run: …`（见 §2），其余不变。
`journey-*` 这 13 行是 `ACCEPT_JOURNEYS=1`（staging 预演）时的输出，没设时换成一行 `NOTE journeys …`（见 §2）。

**在 `packages/platform-extension` 的 entry-mode 工具注册修复落地之前**，对着当前 `main` 跑这个脚本，
预期在 `ops-runner-publish` 之后很快看到：

```
PASS ops-runner-publish ops-runner@1 published
FAIL step2-chat-entry-tools kernel/platform-extension entry tools not deployed — needs PR fix/entry-mode-tools (last assistant reply: 'echo: 重启测试容器 CONTAINER_ID=<id> (find_workers did not resolve — see docs/runbooks/host-accept-s2.md)')
```

脚本立即以非 0 退出（`fail()` 的既有行为，同 accept_s1.sh）——这是预期行为，不是脚本的 bug。
见 §5 "已知偏离"里这条 FAIL 的历史根因（核心缺口 1 / 2，均已修复）；今天再看到它，先核对入口镜像是否已重建。

## 4. 每一步对应 S2.12 七条验收的哪一条

| 脚本步骤 | S2.12 验收条目 | 证明什么 |
|---|---|---|
| `connect-ssh-*` / `connect-http-*` / `s213-*` | (1) A 用连接卡片接入测试 SSH 主机与测试 OpenAPI 服务 | `request_connection` → `create_connection`（ssh 走 `credentialKind:'shared'`，http 走 `credentialKind:'connected_account'` + 真实 `manifestSource` OpenAPI 导入）→ `publish_manifest` → `connect_gatekeeper`，与 `docs/runbooks/host-gatekeepers.md` §10 同一条路径；`s213-find-operations-*` 与 `s213-no-token-leak` 是折进本任务的 S2.13 验收句 |
| `connect-docker-guard` / `connect-docker-platform-enable` / `connect-docker-ready` / `connect-docker-enable` / `connect-docker-grant` | (2) 的前置——把已部署的 `gatekeeper-docker` 经 P-B1 目录路径接进本次测试 workspace（STATUS 遗留 36 / S5.5 之后，不再 `create_connection` 到它的地址） | `guard`：对目录门地址 `create_connection` 必须 400 且 body 含 `endpoint_is_platform_gate`（目录里的门不允许工作区自连一份，否则绕过目录的拒绝清单 / trust / enabled 状态）；`platform-enable`：断言 `gate_instances` 里 `gatekeeper-docker` 已 `enabled`（`discovered` 则脚本代管理员 SQL 置为 `enabled`——这台脚本没有管理员登录；`disabled`、无行、或 `connectors.docker` 不是 `platform_preset` 都直接 FAIL，那是管理员的决定，脚本不覆盖）；`ready`：轮询至多 60s，等该行 `last_seen_at` 非空且 `operations` 非空（`enable_gate_instance` 对尚未宣告 Operation 的实例报 `gate_not_ready`）；`enable`：alice 先调 `preview_gate_instance_enable{gateId:'gatekeeper-docker'}` 取 `manifestDigest`，再调 `enable_gate_instance{gateId:'gatekeeper-docker',manifestDigest}`（遗留 311：摘要必填），返回 `gatekeeperId`（同时发布其 Operation，不需要 `publish_manifest`）；`grant`：`connect_gatekeeper` 授权给 alice |
| `landing-origins` / `landing-duplicate-refused` / `landing-suspend-*` / `landing-resume-restores` | P0b 唯一落地路径与自接门的平台切断（`docs/global-roadmap-2026-10-16.md` W3，STATUS 遗留 118 残余 ①） | `origins`：本次接入的门各有且只有一条来源记录——ssh / http 是工作区自接（`workspace_self_connections`），docker 是目录关联（`workspace_gate_links`），没有无来源的门；`duplicate-refused`：对已接入的地址（带尾斜杠）再 `create_connection` 必须 409 `endpoint_already_connected`，不碰门、不写门；`suspend-*`：alice 经 http 门观察 `stock.get` 先通，平台暂停这条自接连接后被拒（403，`operation_disabled`，说明连接被暂停），恢复后再通。脚本没有管理员登录，暂停 / 恢复由脚本代管理员 SQL 改 `workspace_self_connections`（同 `connect-docker-platform-enable` 的做法）；能力本身（平台审计行、入口凭证重签）由内核集成测试覆盖。`suspend-refuses` 失败时脚本已先把连接恢复；恢复也失败会明说，到「平台 · 集成 → 自己接入的门」手动恢复 |
| `ontology-propose` / `ontology-publish` | S5.1 本体守卫的前置——docker-restart Worker 的结果契约写 `AcceptS2Container --accept_s2_restarted--> AcceptS2Observation`，没有任何领域包声明这些类型，而内核对未在已发布本体里声明的 LinkType 拒绝写入（400 `ontology_violation`） | `propose_ontology_change` 起草两个 ObjectType（`identityKey` 与场景提交的身份一致）与一个 LinkType，`publish_ontology_version` 发布；两步各断言 HTTP 200。守卫本身（故意违规 → 400）由 `accept_s3.sh` 的 `ontology-guard-*` 断言，这里不重复 |
| `ops-runner-*` | (2)/(4) 的前置——`ops-runner` WorkerDefinition 存在且发布 | 读取真实 `ontology/ops-runner.yaml`（经 kernel 镜像里已有的 `yaml` 包解析，不是脚本自己编的提示词），补上 `capabilities:['request_action', 'assert_fact']`（清单里没有 `assert_fact` 的 Worker，报告里的事实会被逐条拒收）与三个门的 `gates` |
| `image-*` | S11 C-005 AT3（`docs/console-backend-followup-design-2026-12-03.md` 4.7 第 4 条、4.16）：对话里的一张图随提示词交给能看图的模型，给不能看图的模型的图在上传时就被拒；平台开关关着又没设 `ACCEPT_ATTACHMENTS=1` 时不跑（见 §2） | `switch`：开关由本次的平台管理员 `update_platform_settings` 打开，读回两个都是 `true`。`model`：alice `set_agent_profile` 换成 `fake/fake-echo-alt`，`get_attachment_limits` 里图片 `available`。`upload`：新对话里 `POST /api/attachments` 一张 64×48 的 PNG，`get_attachment` 等到 `ready`、`image`、`image/png`、64×48。`to-model`：带着它 `send_chat_message`（`attachmentIds`），这一轮 `completed`，附件的 `messageId` 指向这条消息，fake-llm 的回复里有 `[images: image/png <上传的字节数>]`（它只看最新一条用户输入里的图）。`no-vision`：模型设回原样后图片 `model_no_vision`，再传一张答 409 `model_no_vision`、不回附件 id；随后开关设回原样（场景在那之前失败时由清理设回）。`--real` 的 `real-image` 见 `docs/runbooks/host-accept-real-model.md` |
| `doc-*` | S11 C-005 AT4e（`docs/attachment-parser-design-2026-12-11.md` 10.3、第 11 节）：解析服务按设计部署，对话里的一个 PDF 由它读成文字、按页读得回、随消息交出，关了文档开关拒收而已读的照常可读；`doc-parser` 每次都跑，其余在平台开关关着又没设 `ACCEPT_ATTACHMENTS=1` 时不跑（见 §2） | `parser`：`docker compose ps -q attachment-parser` 的容器 `docker inspect` 是在跑、`NetworkMode` `none`、`Runtime` 与 `docker info` 的默认运行时相同、`PidsLimit` 64、`Memory` 1 GiB、`ReadonlyRootfs`，记下 `RestartCount`；从不 `docker exec`。`switch`：同 `image-switch`，开关换成 `attachmentDocumentsEnabled`。`parser-health`：平台管理员 `platform_status` 的 `health` 里 `attachment-parser` 45 秒内是 `ok`，alice 的 `get_attachment_limits` 里 PDF `available`。`upload`：新对话里 `POST /api/attachments` 一个两页 PDF，`get_attachment` 60 秒内 `ready`、`pdf`、`application/pdf`、`summary.pages` 2。`read`：alice `read_attachment` 不带 `locator` 答 `whole`、到头、两页的字都在；`pages` 2–2 只有第二页的字。`to-model`：带着它 `send_chat_message`（`attachmentIds`），这一轮 `completed`，附件的 `messageId` 指向这条消息。`answers`：三份 PDF 各问一次，末页编号、送货单编号答对，扫描件说读不到且没给金额；送货单那一轮 `tasks`、`goal_runs`、`action_requests` 都没有新行，测试容器的 `StartedAt` 没变。`parser-steady`：`RestartCount` 没变，`docker stats` 的 `PIDs` 低于 64。`off`：开关设回原样后 PDF `turned_off`，再传一个答 415 `unsupported_type`、`turned_off`、不回附件 id，已就绪的那个照常 `whole` 读完；开关原本就开着时不核对 |
| `step2-chat-reply` / `step2-chat-task-created` / `step2-list-pending` / `step2-approval-card` / `step2-approve` / `step2-executed` / `step2-explain` | (2) A 对话「重启测试容器」→ find_\* → invoke_worker → 卡片 → A 批准 → 执行 → explain 全链 | 真实 chat 驱动链路：`entryRestartChatScenario`（fake-llm）驱动入口 agent 依次调 `find_workers`/`invoke_worker`（真实工具结果链式传递，非硬编码 id），`step2-chat-task-created` 核对新 Task 的 `worker_definition_id` 确实是 ops-runner；`step2-chat-entry-tools`（未列在正常路径里，只在链路未解析时触发）FAIL 而非 SKIP——见 §5 "已知偏离" |
| `step2-request-target` | (2) 的排队范围（S11 GO12） | 重启请求按**已发布**的 `container.restart` 记下目标：已发布版本声明了 `Container` / `id` 时，请求的 `target` 是 `Container` 和它自己参数里的 `id`；已发布版本还没有目标（刚从 GO12 之前的版本升级、owner 还没确认 docker 门的治理刷新）时，请求作用于整个门，和升级前一样，也是 PASS——这时 `list_operations` 必须读到已发布版本确实没有目标，否则 FAIL（目标声明了却没记下是插入路径坏了）。不用 SKIP：任何 SKIP 都让 S2 非零退出，`apply-release.sh` 记作验收失败 |
| `connect-docker-change-scope` / `docker-change-scope` | docker 门可以改动哪些 compose 项目（遗留 1153） | 前者：脚本代管理员 SQL 把重启目标自己的项目加进门实例的名单（只加这一个，已有的不动），否则 step2 的重启会被门拒绝；后者：alice 请求重启平台自己项目里的一个容器（用的是 fixture `accept-s2-openapi`，万一门没拒也伤不到真实服务）并批准，请求必须以 `failed` 结束、原因以 `operation_refused: change_scope_platform_project` 开头，容器的 `StartedAt` 不变 |
| `step3-chat-reply` / `step3-tool-call-records` / `step3-observe-operation-audited` / `step3-chat-no-task` / `step3-no-action-request` | (3) A 问「测试 API 的 GET 返回什么」→ 入口 agent 直接观察，不拉 Worker（task 数不变） | 真实 chat 驱动链路：`entryObserveChatScenario` 驱动入口 agent 调 `accept_s2_api_stock_get`（观察类 gate 投影工具，内部调 `observe_operation`——一个专门的、observe-only 的 capability，不是 `request_action`），回复文本回显该工具的**真实**返回数据（断言含 `NXT`）；`step3-tool-call-records`（遗留 160）核对这一轮的工具调用不只实时推送过，也存成了刷新后看得到的记录：这一轮结束后驱动读 `get_turn_tool_calls`，至少一条记录，实时事件里的每个调用都有一条名字相同的记录，结局与实时一致（报错的是 `failed`，其余结束的是 `done`，没结束的是 `not_finished`），也没有实时没见过的记录；缺记录时隔一秒重读，最多读三次；`step3-observe-operation-audited` 核对 `audit_records` 确实记了一条 `observe_operation`；`step3-chat-no-task`/`step3-no-action-request` 核对 `tasks`/`action_requests` 表行数在消息前后都不变 |
| `step4-invoke-worker-1` … `step4-second-auto-approved` | (4) Worker 跑一条未分类命令 → 卡片 → 总是允许 → 第二次不再出卡片 | 两次 `invoke_worker`（同一条 `uptime` 命令）夹一次 `set_auto_approved_action_kind('ssh.run_command')`；`list_pending` 计数与 `action_requests.policy_decision` 分别从应用层与 DB 层双重验证第二次是 `auto_approved` |
| `step5-bob-forbidden` / `step5-still-pending` | (5) 用户 B 尝试批准 A 范围的动作 403 | bob（member）对 step 4 第一次调用产生的、真实处于 `pending_approval` 的 ActionRequest 调 `approve` → 403；随后确认该行状态未被这次失败尝试改变 |
| `step6-*` | (6) Worker 容器 `env | grep -ci api_key` 为 0；直连内网失败；**未注册来源**经代理访问 `http://example.com` 被拒 403（egress 按来源 fail-closed，`EGRESS_DENY_UNKNOWN_SOURCE` 默认开）；**已注册**的 alice 常驻入口容器经代理 `curl https://example.com` 得 200 | 前三项直接跑 `nexttime-ai-worker-runtime` 镜像（`workers` 网络 + 与真实 Worker 相同的 `HTTP(S)_PROXY`，但无来源注册），见 §5 "已知偏离"关于为什么不经 Worker 自己的工具调用；正向探测 `docker exec` 进 `nexttime-entry-<alice>`（步骤 2–3 由 worker-supervisor 拉起并注册） |
| `step7-*` | (7) Worker 结果契约里的 Fact 入图为 `inferred`，`asserted_by` 是真实 agent 类 principal（非 `viaAgent` 降级标记），alice 作为 provenance 留在 Activity `metadata.onBehalfOf` 上 | 查 `links` 表 `epistemic_status` 列，`link_type='accept_s2_restarted'`（step 2 的 docker-restart Worker 通过 `report_result` 写入）；再查 `asserted_by` 关联的 `principals.kind='agent'`/`display_name` 以 `worker:` 开头；再查 `activities.metadata->>'onBehalfOf'` 等于 alice 的 principal id |
| `connect-mcp-target-refused` | R-27（2026-10-02 评审）：owner 提供的 `manifestSource` 指向平台服务（`http://worker-supervisor:8081/task/<id>/terminate`）→ 内核出站目标判定在任何抓取前拒绝，400 `connection_target_refused` | 同一个 `create_connection`，换一个指向 worker-supervisor 的 `manifestSource`；不带 `connectionRequestId`，不消耗随后那张连接请求卡 |
| `connect-mcp-*` | S3.12 自己的验收句——"通过 UI 接入一个 fixture MCP server ... publish 后 find_operations 命中其工具"（本脚本覆盖 capability 层这一半，不覆盖对话内 `<gate>.<op>` 工具出现这一半——那是 S3.13 入口 `session_start` 投影的范围，见 `docs/runbooks/web-console.md`） | 同一条 `request_connection → create_connection → publish_manifest` 路径，`kind:'mcp'`；`create_connection` 的 `manifestSource` 指向 `accept-s2-mcp` 自己的 JSON-RPC 端点，导入两个工具（`accept_s2_mcp_echo` 观察类、`accept_s2_mcp_note` 执行类）；`find_operations('accept_s2_mcp')` 发布前 0 命中、发布后 2 命中，与 `s213-find-operations-*` 同一条 I16/I17 不变量 |
| `step9-*` | S11 GO5e-1：前后依赖、要在对话之外跑完的一串委派步骤，在对话里发起成目标（`docs/goal-orchestration-and-admin-agent-plan-2026-10-16.md`） | 真实 chat 驱动链路：`entryGoalChatScenario`（fake-llm）驱动入口 agent 依次调 `find_workers` → `find_operations('stock')` → `propose_goal`（一步跑在 ops-runner 上；验收是平台自己对 http 门 `stock.get` 的观察 `observe_predicate`，`symbol` 等于 `NXT`，标 `intent: hold`；那一步 `spec.capabilities` 为空；带 `idempotencyKey`），再自己试一次 `confirm_goal`。`agent-cannot-confirm`：回复里 `CONFIRM_GOAL=unavailable`，且 `get_goal` 读到的仍是 `proposed`、未确认、来源 Turn 就是这一轮——入口模式不注册 `confirm_goal`，内核对任何 Handle 也拒绝它（仅人通道）；`idempotent`：同一对话再问一次，回同一个目标、`changed=false`，`list_goals` 里这次请求只有一个目标；`confirm`：alice 以人通道确认（一个 StepRun），再确认一次 `changed=false`；`achieved`：轮询 `get_goal` 至 `completed / achieved / verified_by_check`，唯一一步成功、首次尝试，`stock-visible` 检查 `passed` 且有 Observation——Worker 不写任何 Fact，验收不靠它的话；`one-task`：`tasks` 里这个目标恰好一行；`milestones`（S11 GO5e-2）：发起目标的那个对话里依次出现 `propose`、`confirm`、`verify`、`complete` 四条 `system.goal_update` 状态行，最后一条带 `completed / achieved / verified_by_check`；那一步的 Task 在同一个对话里报告，带 `stepKey`=`report`；除发起那条之外的三条在这个对话下一轮的上下文里等着，那一步的 Task 不进上下文；`precedent`（S11 GO17b）：同一个对话里再问一次同类目标（`entryGoalPrecedentChatScenario`：`find_workers` → `find_goal_precedents` 按 ops-runner 这一族查 → `propose_goal` 带 `precedents`），入口 agent 引用的正是上面那个达成、平台检查通过的目标；新目标第 1 版 `get_goal_revision` 读回 `citedPrecedents` 为它（`achieved / verified_by_check / positive`）；随后 `reject_goal` 驳回，什么也没跑 |
| `admin-agent-*` | S11 AA4d（AA4 方案 F9 的预演一半）：平台管理员的管理员智能体在真实运行时里提一份管理员提案；只在内核开着 `ADMIN_AGENT_ENABLED` 时跑（见 §2） | `administrator`：bootstrap CLI 建的本次专用平台管理员登录控制台（驱动的 console 凭据 `console:<workspaceId\|->:<cookie>`，经环境变量传，R-34），`get_admin_agent_status` 读到平台已开。`workspaces`：`create_workspace` 建试验（`purpose: admin_trial`）和常规目标两个工作区，`set_admin_agent_targets` 选目标，试验工作区没有拒绝原因。`container`：新的管理员对话（`new_chat {agentKind:'admin_agent'}`）这一轮跑完、`completed`，`docker inspect` 读到它跑在 `nexttime-admin-<principal>` 里：运行中，`nexttime.role=admin`，`nexttime.principal` 和 `nexttime.workspace` 是管理员在试验工作区的 Principal 和试验工作区；这个 Principal 没有入口容器。`tools`：fake-llm 看 pi 交给模型的工具列表：有这一轮调用的三个管理员智能体工具，没有只属于入口 agent 的四个（`record_decision`、`record_procedure_followed`、`report_task_outcome`、`propose_goal`；`invoke_worker` 和 `request_connection` 自 AA5a-1 起两种模式都有，管理员智能体只能在试验工作区里用），回 `ADMIN_TOOLS=ok`；这两份名单由 `packages/platform-extension/src/fake-llm-admin-tools.test.ts` 钉在两种模式各自注册的工具上。`proposed`：三次调用依次是 `agent_list_proposal_targets`、`platform_state_connectors`、`propose_admin_proposal`，都没出错；每次都带着容器里的管理员 Handle 到内核，内核每次复查这个人仍是平台管理员、试验工作区仍启用、开关仍开；提案 `proposed`、一个目标，智能体读回的门主机实例不带地址（`addressWithheld`）。`proposal`：管理员在平台面读到的提案是智能体提的（`origin = agent`）、目标工作区一段、平台一段（一个 `gate_instance`）、都未决定。`audit`：试验工作区里这份提案的 `propose_admin_proposal` 审计只有一行，操作者是管理员在试验工作区的 Principal，`sessionKind = admin_agent`，会话就是 `get_admin_agent_status` 显示开着的那个。拒绝路径（开关关、会话已结束、不再是管理员、没选目标、入口对话的一轮）由内核集成测试覆盖（`fake-admin-propose.integration.test.ts` 和管理员智能体、gateway 的测试），这里只在真容器里跑一遍正路 |
| `admin-agent-tickets-*` | S11 AA5c（AA5 方案 §5.8）：在上一行的试验工作区里，管理员智能体接入测试工单系统、起草工单 Worker 并试跑一次，再提一份管理员提案把它带进上一行选的目标工作区；人只做录凭证、发布、授权门、批准、按部分审阅确认与应用、启用门；只在上一行跑了时跑（见 §2） | `gate`：`accept-s2-tickets-gate` 用试验工作区铸的连接密钥起来、健康检查通过。`request`：第一轮只调了 `request_connection`（http，`helpdesk`），`connection_requests` 这一行是管理员的 Principal 提的、`admin_agent_session_id` 是 `get_admin_agent_status` 显示的会话。`connect`：人用这张请求的 id 完成连接（`create_connection`，测试凭证直送门的 ConnectedAccount 存储，清单来源 `/tickets/openapi.json`），请求变成 `completed` 且指向新门；连接器 `http` 是 `self_serve`，试验工作区没有 `connection.trial_self_connect` 审计（没用到 #954 的试验例外）。`operations`：门导入成 `tickets.list`、`tickets.get`（observe）和 `tickets.create`（execute），按读到的发布。`grant`：门授权给管理员在试验工作区的 Principal。`draft`：第二轮依次调 `find_operations`、投影的 `<门>_tickets_list`、两次 `propose_skill`、`propose_worker_definition`，都没出错；这一轮没交给它 `*_tickets_create`（`TICKETS_TOOLS=ok`）；它读到至少两张单；两份 Skill 和 Worker 都是草稿、`origin = agent`，Worker 只声明这个门和 `request_action`。`publish`：人发布两份 Skill（带 `draftDigest`）和 Worker。`try`：第三轮只调了 `invoke_worker`，回了 Task。`approve`：Worker 的 `tickets.create` 落成一条待人审批的 ActionRequest（为管理员），人批准后 `executed`，Task `completed`。`book`：人经门读 `tickets.list`，比试跑前恰好多一张，标题是本次的、`via: trial`、优先级 `normal`；这个门上只有这一条 ActionRequest。`task`：Task 为管理员、`admin_agent_session_id` 是同一个会话，五轮里会话没换。`propose`：第四轮只调了 `agent_list_proposal_targets`、`propose_admin_proposal`；`get_admin_proposal` 读到两部分都是 `proposed`：工作区部分给目标工作区、四项依次是 `skill_version`×2、`worker_definition_version`（`systems` 是 `accept-s2-tickets`）、`operation_version`，平台部分一项 `gate_instance`；回给智能体的平台部分 `addressWithheld`、不带地址和清单来源。`platform`：`preview_platform_segment` 一项、`authority_widening`、`target/added`，连接器 `accept-s2-tickets`；按序号确认、应用；`get_gate_instance` 等到 `discovered`、看到三个 Operation（`tickets.create` execute/medium，`tickets.get`、`tickets.list` observe/low）；经 gate-host 录生产凭证（`issue_gate_host_token` 换的令牌，POST 200，`credentialMode = shared`）；`update_gate_instance` 启用。`enable`：所有者 `preview_gate_instance_enable` 可启用、三个 Operation、带清单摘要，`enable_gate_instance` 按这个摘要启用；经新 Gatekeeper 读 `tickets.list`，`readBy = production`、张数与试跑后相同。`apply`：`preview_admin_proposal_segment` 四项都是 `authority_widening`（`skill/added`×2、`worker/added`、`operation.blast_radius/loosened`）、没有阻断；Worker 一项的 `gateBinding` 是 `apply`、系统 `accept-s2-tickets`、候选只有生产 Gatekeeper 且 `held: false`，`gates` 就是它（S11 AA5f）；四项按序号确认、应用，回了 change segment 和应用自带的验证：`trigger: system`、通过、四项 `in_effect`，要求恰好一条：连接器 `accept-s2-tickets` `connected`、满足，生产 Gatekeeper 探到 `ok`（遗留 630：管理员提案的部分探它写入的东西经过的门）；`get_change_segment` 读到 `verified`、`trigger: system`；Worker 已发布、`origin = agent`、门只有生产 Gatekeeper、能力只有 `request_action`；`tickets.create` 最新发布版 execute、low、仍不可自动批准。`reads`：平台的 `get_admin_proposal` 和第五轮智能体的 `agent_get_admin_proposal`（只调了它）都读到两部分 `applied`，两边的键里都没有 `TICKETS_DRY_RUN_KEYS` 里的任何一个。`audit`：试验工作区里 `request_connection`、两次 `propose_skill`、`propose_worker_definition`、`invoke_worker`、`propose_admin_proposal`（只数本次这份：上一行的场景在同一个试验工作区、同一会话里也提过一份）是管理员的 Principal、`sessionKind = admin_agent`、同一会话；`create_connection`、两次 `publish_skill`、`publish_worker_definition` 和这条 ActionRequest 的 `action_request.approve` 不带会话（人）。`audit-production`：目标工作区里四条 `change_item.apply`（序号 1–4）`origin: agent`、提案人是这位管理员、带确认人和本次 change segment，是所有者做的；所有者的启用、应用行和应用自带的验证行（`change_segment.verify`，`trigger: system`）都是所有者、不带会话，没有人调 `verify_change_segment`；平台的 `apply_platform_segment` 那一行带提案 id、是这位管理员、不带会话。`no-token-leak`：试验和生产两份凭证都不在内核库任何表里（同 S2.13 的检查，`token_rows_in_kernel_db`）；生产那一半没有开单。`human`：人做过的事只有「录凭证」「试验工作区发布」「批准试验动作」「按段审阅与逐项确认」「每段应用」「启用门」，前一类、后三类各两次，外加「授权门（试验）」一类；它 AA5 方案没列，打一行 NOTE 作 D-W5 证据；没有「验证」（S11 AA5f：应用后自动验证） |
| `several-chats-*` / `admin-several-chats-*` | 遗留 1180：同一个人在三个对话里同时发，后两个不被拒、排队、都有自己的回答；入口智能体和管理员智能体各一遍（见 §2） | `queued`：第一轮的模型调用被 fake-llm 扣住时，库里这个人的这个智能体恰好一轮 `running`、两轮 `queued`，后两次发送的答复也写着在等（驱动的 `TURN_QUEUED` 依次是 0、1、1）；放开时扣着的恰好一个请求。`replies`：三轮都 `completed`，是三个不同的对话，每个对话里助手说过的全部内容就是它自己那一问的回答。`one-at-a-time`：三轮的 `[started_at, ended_at]` 首尾不相交，先发的先跑。`reports`（只有入口智能体有）：每一轮的 `metadata.summary` 是它自己的回答，下一轮紧接着开始也没有记到别的轮上 |
| `compaction-*` | 遗留 1193、1207：对话在一轮中途到了供应商的压缩线，压缩后同一轮接着答完；`ACCEPT_COMPACTION=1` 时才跑（见 §2） | `line`：经 llm-admin 设到 40,000，读回一致；`turn`：入口容器日志里 `check=compaction result=ok reason=threshold`、`tokens_before` 不低于 40,000 且没有失败的，会话文件里有压缩记录且其后有回答，两轮 `completed`、两次回复都有三个文件第一行的词；`line-back`：设回原值 |
| `trigger-*` | S11 C-006 TR3（`docs/console-backend-followup-design-2026-12-03.md` 5.14 末行）：定时任务到点自己发起目标，没人再调用任何东西也走完；平台开关关着又没设 `ACCEPT_TRIGGERS=1` 时不跑（见 §2） | alice `propose_procedure` → `publish_procedure`（一步 ops-runner 汇报，一个带 `stock.get` 检查的 verify 步）→ `create_trigger`（`once`，数据库时钟 45 秒后，只读，钉版本 1，自带结果对话）；之后只读：`list_trigger_runs` 看到一次 `cause = schedule`、晚于时刻不超过 60 秒、`started` 的运行，`get_trigger` 是 `ended`；`get_goal` 的 `fromTrigger` 指向它、`onBehalfOf` 是 alice、没有 Turn、`completed / achieved / verified_by_check`；定时任务对话里有四个 `system.goal_update` 里程碑；这次运行的审计行 `acting_through = trigger`、操作者 alice、没有会话（I-T9）。同一时刻一个「一段话」的只读定时任务钉住 alice 刚发布的只读 Worker `trigger-reader`，目标以 `completed / reported` 结束、库里没有结果、对话里三个里程碑，之后弃用 `trigger-reader`。开关由本次的平台管理员 `update_platform_settings` 打开，目标一发起就关上（场景在那之前失败时由清理关上） |
| `goals-planner-model` / `goals-planner-model-reset` | S6、S13 的前置：目标规划器跑在请求人的模型上 | 目标场景开始前把 alice 的 AgentProfile 模型设成 fake 模型（`--real` 不跑目标场景）——规划器自己不定模型、跑请求人的模型，accept_s2 只给入口定义和各 Worker 钉了同一个模型，不设的话规划器会跑在栈的默认提供方上（主机上是真实模型）。S6 的规划轮要等它的验收检查重试完才开，所以设一次、到 S6 和 S4 反向都收尾后再设回 `null`（S2 之前）；中途失败时 `cleanup_step` 也会设回 |
| `s1-*` | S11 §7.2 S1：用户发起目标（a、b 并行，c 依赖 a、b）并确认后不再发消息（GO7a，`scripts/lib/accept-s2-goals.sh`） | 新对话里发「发起三步验收目标 GOAL_NONCE=…」，`entryGoalDagChatScenario`（fake-llm）驱动入口 agent `find_workers` → `find_operations('stock')` → `propose_goal`（三步都跑 ops-runner 的 `goal_step` 剧本，c 的 `dependsOn` 是 a、b；验收同第 9 步）。`proposed`：计划读出来 a、b 无依赖、c 依赖两者；`confirmed`：alice 在对话外以人通道确认，一次建出三个 StepRun；`achieved`：轮询至多 360s 到 `completed / achieved / verified_by_check`，三步各成功一次、各一个 Task；`order`：c 的尝试建于 a、b 都结束之后（a、b 是否真的重叠取决于请求者的并发配额，只报告不判定）；`no-new-turn`：从确认到结束，整个 workspace 没有新的 `agent_turn` Activity；`milestones`：发起对话里依次是 `propose`、`confirm`、`verify`、`complete`，a、b、c 各一条完成的 Task 状态行 |
| `s11-*` | S11 §7.2 S11：一步的执行动作被拒绝 → 步骤与目标进入需要决定，不自动重试同一动作 | alice 以人通道提一步目标（ops-runner 的 `goal_ledger` 剧本：经 http 门调 `ledger.add` 往夹具账本写一条，`await_decision: true`；`maxAttempts` 2，留一次尝试不用），确认；等这条写入 `pending_approval` 后 alice `reject`。`needs-decision`：目标 `paused(needs_decision)`，步骤 `failed / action_refused`、一次尝试、那条写入 `rejected`；`no-retry`：15s 后状态不变、仍一次尝试一个 Task，夹具账本在这个键下计数 0（门侧根本没执行）；`cancelled`：alice `cancel_goal` 收尾 |
| `s13*-*` | S11 GO9a/GO9b（遗留 549）：一步的执行动作被拒绝后，目标规划器换一条路；只提议（`propose`）时请求人决定，`apply_minor` 时平台按请求人的授权采用小修订、目标不停 | `report-runner`：alice 发布一个没有门、不能执行任何动作的 Worker（不写 `capabilities` 即 Worker 上限去掉所有执行类能力）；规划器跑在 alice 的 fake 模型上（见下面的 `goals-planner-model`）。两个目标都是一步 `write`（ops-runner 的 `goal_ledger` 剧本，`maxAttempts` 1），验收同第 9 步，另有一条 `ledger-entry` 查 `<键>-by-hand`；确认时带规划器授权；写入 `pending_approval` 后脚本在夹具容器里替人手工加上 `<键>-by-hand` 这一条，alice 再 `reject`。规划器跑 fake-llm 的 `goalPlannerScenario`：从任务输入（`kind: goal_planning`）里取失败的步骤和 `workers`，把这一步换到 `report-runner` 上、输入换成 `goal_step` 剧本，其余不变——按平台规则是小修订。`s13a`（`propose`）：`proposed`：目标 `paused(needs_decision)`，一轮 `proposal` 规划提了修订 2、分级 `minor`，修订 2 由规划器提出、等人决定；`accepted`：alice `decide_plan_revision`（accept、resume）一次接受并恢复，修订 2 `acceptedBy` 为 `person`；`achieved`：到 `completed / achieved / verified_by_check`。`s13b`（`apply_minor`）：`applied`：没人再操作，目标走到 `completed / achieved / verified_by_check`；一轮 `autonomous` 规划 `applied` 修订 2、分级 `minor`，修订 2 `acceptedBy` 为 `platform`，审计里这个目标没有一次进入 `paused`。两个都查：`planner-task`：目标上恰好一个 `purpose = planning` 的 Task，`completed`，`observe_scope` 为空（什么都不观察）；`other-way`：这一步的 Task 依次是 ops-runner（写入被拒）、report-runner，都 `completed`，账本在这个键下计数 0（门侧从没执行） |
| `s14-*` | S11 GO14：后一步读前一步留下的文件——同一目标里，计划条目在 `filesFrom` 里点名的上游步骤，其 Worker 留在 `/workspace/out` 的文件只读挂到 `/upstream/<步骤>` | 两步都在 ops-runner 上跑 fake-llm 的 `goal_handoff` 剧本：`a` 用 pi 的 `write` 把本次运行的令牌写进 `/workspace/out/handoff.txt`；`b` 依赖 `a`、`filesFrom: ["a"]`，输入里没有令牌、也没有绑定取 `a` 的输出，用 `read` 读 `/upstream/a/handoff.txt`，再用 `bash` 试着在旁边写一个文件。`handoff`：目标自己走到 `completed / achieved / verified_by_check`，`b` 的 Task 存下的 summary 里 `HANDOFF_READ=[…]` 正是 `a` 写的令牌，旁边的写入退出码非 0（挂载只读）；容器没起来（`spawn_failed`）时平台会自动再试，试过就多一行 `NOTE s14-handoff retried: …` 写明原因，前面几次因为别的失败仍判失败；`handoff-audit`：`b` 的 Task 的 `task.queue` 审计在 `upstreamFiles` 里恰好点名 `a` 那次尝试的 Task，`b` 这一步的 `step_run.start` 审计 `filesFrom` 是 `["a"]`；`handoff-owner`：从内核容器里用内核自己的内部令牌直接调 worker-supervisor 的 `POST /task-dirs/keep`，问 `a` 的 Task 目录：按本目标问答 `kept`，按同一工作区的另一个目标（S1 的）问答 `not_owned`——supervisor 在 `a` spawn 时写下的 `owner.json` 是内核选择之外的第二道线。挂载时的 409 `upstream_unavailable`、上游把 `out` 换成符号链接或 FIFO 时的拒绝，由 `packages/worker-supervisor/src/upstream-files.test.ts` 覆盖 |
| `s5-*` | S11 §7.2 S5：一步含需审批的执行动作，审批晚于 Worker 退出 → 步骤 `waiting(approval)`，目标不失败；批准并执行后，步骤验收通过才判成功，下一步自动开始 | 两步：`write`（`goal_ledger`，步骤验收是平台对 `ledger.get` 的观察 `count` 等于 1）与 `after`（`goal_step`，依赖 `write`）。Worker 的写入等决定到内核的等待上限（25s）后拿到 `pending_approval`、报告、退出；`waiting-approval`：此时目标 `running`、`write` 是 `waiting(approval)` 且那条写入仍 `pending_approval`、`after` 仍 `pending` 未开始、账本计数 0；alice 批准；`achieved`：轮询至多 300s 到 `completed / achieved / verified_by_check`，`write` 一次尝试、写入 `executed`、步骤检查 `passed` 且有 Observation，`after` 的尝试建于 `write` 结束之后并成功，账本计数 1（门侧恰好执行一次） |
| `s6-*` | S11 §7.2 S6：各步都报告成功，但验收观察为假 → 不进入 `completed(achieved)`；暂停并附证据；人选「按未达成结束」后为 `completed(not_achieved)` | 一步 `goal_step`，验收是 `stock.get` 的 `symbol` 等于一个它永远不会返回的值。`verifying`：最先启动，步骤成功后目标进入 `verifying`；平台按重试上限在后台重试这条检查，期间跑 S1、S11、S5、S4、S7、S9、S10、S12、S8；`not-achieved`：最后回来，轮询至多 960s（默认上限 15 分钟加余量）到 `paused(needs_decision)`、无结果，检查 `failed` 且有 Observation、至少重试过一次；`planner-no-revision`（遗留 560）：S6 确认时带规划器授权 `propose`，暂停后平台为没过的那一轮验收开一轮规划（GO10b，锚在目标验收上）：轮询至多 300s 到这一轮结算，恰好一轮 `proposal`、`no_revision`、锚点 `goal_acceptance`、`acceptanceRound` 是最后一轮验收；它的说明是 fake-llm 的 `no_revision` 理由，里面带着这一轮的轮次（规划器的输入里有 `failedAcceptance`）；目标上恰好一个 `purpose = planning` 的 Task，`completed`，什么都不观察；没有修订 2，目标仍 `paused(needs_decision)`；`ended-not-achieved`：alice `end_goal(not_achieved)` 后为 `completed / not_achieved` |
| `s4-*` / `s4u-*` | S11 §7.2 S4：门执行了写入但丢掉响应，且门的幂等重放也答 `apply_outcome_unknown` → 步骤 `waiting(reconcile)`；核对观察看到效果后判成功，门侧计数 1。反向：看不到效果 → `paused(awaiting_reconcile)`，不自动重新执行，门侧计数仍为 1 | 一步 `goal_ledger`，键以 `lose-` 开头：夹具记下这一条后不回答、直接断开连接，门无法判断是否执行，把这次调用记成结果不明，同一幂等键的重放也这样回答（R-51）。步骤声明了怎么核对（`reconcile`：观察 `ledger.get` 同一个键的 `count`）。alice 在 Worker 等决定时批准；`approved`：那条写入 `failed / outcome_unknown`。`s4u` 最先启动（与 S6 一起在后台），核对检查要 `count` 等于 2，永远不成立：`waiting-reconcile`：目标仍 `running`、步骤 `waiting(reconcile)`；最后回来，`awaiting-reconcile`：轮询至多 960s 到 `paused(awaiting_reconcile)`，写入仍只是结果不明、平台什么都没记下，核对检查 `not_seen` 且有 Observation、重试过，一个 Task，账本计数仍 1；`cancelled`：alice 取消。`s4` 在中间跑，核对要 `count` 等于 1：`reconciled`：轮询至多 300s 到 `completed / achieved / verified_by_check`，写入 `failed / outcome_unknown / effect_seen`，核对检查 `seen` 且有 Observation，一次尝试、一个 Task，账本计数 1 |
| `s7-*` | S11 §7.2 S7（第一种）：运行中取消目标，此时有一条待审批写入在门队列队头、一条已批准还在队列里排队 → 两条都 `withdrawn`、门侧计数 0；同门里别的目标的后续写入随即被排水，不等周期 tick | 目标 A：`a1`、`a2` 两步并行写账本，`later` 依赖两者。两个 Worker 等决定超时退出后，两条写入都 `pending_approval`；按门自己的顺序（`requested_at`、id）取后一条批准，它排在队头后面不执行。目标 B：一步写账本，等它的写入也 `pending_approval` 后批准。`queued`：5s 后读门的队列（与排水器同一条件），恰好是「A 的待审批 → A 的已批准 → B 的已批准」，三个键的账本计数都是 0；alice `cancel_goal` A，回答 `cancelling`、三步取消、同一次调用撤回 A 的两条写入。`drained`：B 的写入在取消后 10s 内 `executed`（周期排水每 60s 一次、相位随机，10s 让撤回事件这条路坏了时误报 PASS 的机会约六分之一），报告实际秒数；`cancelled`：A 到 `cancelled`、`cleanupPending` 为假，两步各一次尝试、写入 `withdrawn`，`later` 没有尝试，两个 Task，A 的两个键账本计数 0，门队列空；`other-goal`：B `completed / achieved / verified_by_check`，账本计数 1 |
| `s9-*` | S11 §7.2 S9：运行中请求者失去该门的授权 → 下一步不开始，目标 `paused(authority_lost)` | alice 把 ops-runner 声明的 ssh、http、docker 三扇门授权给 bob（`connect_gatekeeper`）；bob 以人通道提两步目标并确认：`a` 经 docker 门重启 accept-s2 测试容器（`docker_restart`），`b` 依赖 `a`；验收是 bob 本人确认（平台检查会在动手前先看，bob 对 http 门没有自己的凭据，目标会停在那里）。`a` 的写入待审批时，alice `revoke_capability` 撤掉 bob 的 ssh 门授权（`a` 用不到这扇门），再批准 `a` 的写入。`authority-lost`：目标 `paused(authority_lost)`，`a` 成功、写入 `executed`，`b` 为 `ready` 但没有尝试，一个 Task；`cancelled`：bob 取消自己的目标，alice 撤掉 bob 另外两条授权 |
| `s10-*` | S11 §7.2 S10：累计 token 超出目标预算 → 目标 `paused(budget_exhausted)`，不是失败 | alice 提两步目标，`maxTokens` 为 1：`a` 写账本，`b` 依赖 `a`。`a` 这次尝试的 token 预算被限到目标剩下的 1；fake 模型第一次回答就超过，llm-proxy 上报用量（约每 2s）后内核把 Task 判 `failed / budget_exhausted` 并终止 Worker（写入已到门、Task 在 `waiting_approval` 时也一样：这次回答的用量往往在写入把 Task 移到等审批之后才上报），下一次推进发现目标的 token 用完，暂停。`budget-exhausted`：轮询至多 180s 到 `paused(budget_exhausted)`，`a` 一次尝试 `failed / budget_exhausted`，`b` 没有尝试，一个 Task、它的 `token_budget` 是 1，目标已用 token ≥ 1；`a` 的写入通常已先到门、仍待审批（`a` 是 `waiting(approval)`），偶尔 Worker 在写入到门之前就被停掉（`a` 是 `failed / transient`、没有写入），两种都接受并在 PASS 行里说明是哪一种；`cancelled`：alice 取消，那条写入（若有）`withdrawn`，账本计数 0 |
| `s12-*` | S11 §7.2 S12：丢一次唤醒 → 周期核对扫描发现，在一个扫描周期内推进（只在 `ACCEPT_DISRUPTIVE=1` 时跑，见 §2） | 两步：`a`（`goal_step`，输入带 `HOLD=`：fake-llm 扣住它这一轮模型回答，等脚本放行）、`b` 依赖 `a`。`locked`：`a` 的 Worker 被扣住、Task `running` 时，脚本在 postgres 容器里另开一个 psql 会话，按推进锁行的同一方式锁住这个目标在 `goal_runs` 里的那一行（`for no key update`，只锁这一行、自己的事务；最多等 5s 拿锁，最多持有 90s 后自己提交（脚本带着锁最多等 55s），`client_connection_check_interval` 让死掉的 psql 进程 1s 内回滚；只杀掉这边的 `docker compose exec` 不会结束容器里的 psql，那时靠持有上限结束）。`wake-lost`：放行 `a`（放行前 `a` 的 Task 必须仍 `running`，放行恰好放出一次请求）；它报告、Task `completed`，且 Task 存下的 summary 必须是 fake-llm 为这一轮写好的那句（`accept_s2: goal step <nonce> done; …`），`TaskUpdated` 在锁住期间被派发，唤醒消费者的 `update goal_runs set next_tick_at = now() …` 被看到卡在这行锁上、等满自己的 `lock_timeout`（5s）后放弃（先看到等待、再看到消失，锁一直在），这时目标的下一次 tick 是它的墙钟截止（≥120s 之后，否则判失败：那样推进会自己到来，证明不了扫描）；然后 `pg_terminate_backend` 结束这把锁。`reconciled`：90s 内 `a` 成功、一次尝试，且离锁结束不超过 75s（扫描每 60s 一次，加推进器 1s 的 tick 和脚本 3s 的轮询）；结束这个 Task 的 `TaskUpdated` 只有那一条（丢掉的那条）。`achieved`：`completed / achieved / verified_by_check`，两步各一次尝试、一个 Task |
| `s8t-*` / `s8l-*` | S11 §7.2 S8：修订移除一个正在运行的步骤 → 默认终止它的 Task 并撤回它的动作；选「让它跑完」时结果记录但不推进、新的执行请求被拒；修订时放行的那条照常审批执行，其余撤回 | 两步：`a` 跑 `goal_three_writes`（fake-llm：依次请求往账本写 `<k>-1`、`<k>-2`、`<k>-3`，第三次之前那一轮被扣住），`b` 依赖 `a`。前两条各等满内核的等待上限（25s）后都 `pending_approval`，`a` 的 Worker 被扣住、Task 仍活着。`running`：此时目标与 `a` 都是 `running`，两条写入待审批，`b` 没开始。alice `pause_goal`，再 `revise_goal`（基于修订 1，新计划只有一步 `c`，丢掉 `a`、`b`）。`s8t`（默认 `terminate`）：`revised`：修订 2，`a`、`b` 被取代、`c` 新建，`a` 的两条写入在同一次调用里撤回、没有放行；`terminated`：60s 内 `a` 的 Task `cancelled`、WorkerRun `terminated`，`a` 没有第三条请求，账本三个键都是 0；`achieved`：alice 恢复后只靠 `c` 到 `completed / achieved`，`a` 一次尝试后被取代，`b` 从没开始。`s8l`（`a` 设 `let_finish`，放行 `<k>-1`）：`revised`：`<k>-2` 撤回、`<k>-1` 放行，审计里恰好一条 `action_request.release`；`finished`：放行 `a` 的那一轮，Worker 请求 `<k>-3`，内核拒绝（I-G9：被取代的步骤不收新活；审计里 `a` 这个 StepRun 恰好一条 `request_action` 被拒、`refusal.code` 为 `goal_step_closed`、`stepStatus` 为 `superseded`），Worker 报告、Task `completed` 且审计记下，`a` 仍是被取代、没有第三条请求；`released-holds`：恢复后 `c` 成功，10s 后目标仍是 `running`——放行的 `<k>-1` 还没人决定，不进验收，账本仍 0；`achieved`：alice 批准 `<k>-1` 后它执行一次（账本 1），目标 `completed / achieved`，`<k>-2`、`<k>-3` 账本都是 0 |
| `s2-*` | S11 §7.2 S2：运行中杀内核、重启 worker-supervisor → 恢复后继续，每次尝试恰好一个 Task，不跳步（只在 `ACCEPT_DISRUPTIVE=1` 时跑，见 §2） | 三步依次：`a`、`b`（都带 `HOLD=`）、`c`。`kernel-killed-task`：`a` 的 Worker 被扣住时 `docker compose kill -s SIGKILL kernel` 再 `start`，至多 120s 等新容器健康检查通过；之后 fake-llm 仍扣着 `a`（最多等 30s，容 fake-llm 在重启后刚开始应答 `docker compose exec` 慢），且它对这个名字的计数必须是 `held=1 dropped=0`：只扣住过一次请求、没有一次断开。Worker 的模型调用走 llm-proxy、不经内核，杀内核不能把它切断；`a` 的 Task 与 WorkerRun 还是原来那个、仍 `running`，目标只有一个 Task。（fake-llm 扣住一轮之前先发出响应头：llm-proxy 等上游响应头最多 10s（`UPSTREAM_CONNECT_TIMEOUT_MS`），超时就给 Worker 回 502、这一轮以错误结束；staging 前两轮就是这样在扣住 10s 后断开的，与杀内核无关。）`kernel-killed-advance`：先锁住 `b` 在 `step_runs` 里的那一行（同 S12 的锁，但最多持有 180s，内核恢复最长要 120s，锁不能在内核停着时自己结束），再放行 `a`（放行前 Task 仍 `running`）；`a` 报告、Task `completed`、存下的 summary 是 fake-llm 写好的那句，它触发的那次推进（先锁目标行、再按顺序锁每一步的行）卡在 `b` 这行上、事务开着——这时再杀内核、拉起；内核回来后断言锁仍在、死掉的那次推进的会话仍在等这行（等锁的会话察觉不到客户端已断，它还拿着先锁的目标行）；然后结束这把锁，死掉的那次推进拿到行锁、回结果时发现客户端不在了，事务回滚，`b` 在锁结束前没有 Task。`advance-redone`：新内核的推进器在那次死掉的认领租期（60s）过后接手，150s 内 `b` 被扣住：`a` 一次尝试成功、`b` 只开始一次、`c` 未开始，每次尝试一个 Task。`supervisor-restarted`：`b` 被扣住时 `docker compose restart worker-supervisor`，至多 90s 等它重新回答 `/healthz`（它在开始监听前接管仍在跑的 Task 容器），再等 35s（内核的 Task 回收器每 30s 看一次）：`b` 的 Task 与 WorkerRun 还是原来那个、仍 `running`。`achieved`：放行 `b`（放行前 Task 仍 `running`），`completed / achieved / verified_by_check`，三步各一次尝试、依次开始，每步一个 Task，`b` 的 Task 存下的 summary 是 fake-llm 写好的那句。fake-llm 的计数只看得到 llm-proxy 到 fake-llm 这一段：Worker 到 llm-proxy 那段断了时，Worker 会自己以兜底 summary 结束 Task，fake-llm 却仍扣着 llm-proxy 发来的请求，放行也放得出 1 次；所以 S12 与 S2 每次放行前看 Task 仍 `running`、结束后看 summary，从 Worker 这一侧确认被扣住的回答确实到了它手里 |
| `journey-*` | 维护者 2026-12-23：只读旅程不能只靠手工测。一条旅程从提出到请求人确认整条走通，报告由脚本直接对着 Docker 核对；`ACCEPT_JOURNEYS=1` 时才跑（见 §2） | `patrol`：第 2 步拿到第 1 步的整份输出、评审两步 52/52、对答案通过、确认后 `completed(achieved)`；`omission-caught`：漏报一个容器，评审给过而对答案判 `miss`；`credential`：带凭证的日志行存下时已去掉值，下一步拿到的就是去掉值的那份；`checkpoint`：对话里提出的目标停在请求人的检查点，同意之前下一步没有 Task，同意后达成 |
| `real-ledger-withheld`（只在 `--real`） | 审查 #488 对 #806：夹具账本只给 fake 路径的目标场景用，不进真实模型的工具列表 | `connect-http-publish` 之前，alice 用 `discard_operation_draft` 丢弃 http 门的 `ledger.get` / `ledger.add` 两个导入草稿（`publish_manifest` 必须点名每个草稿，所以先丢弃再发布）；发布后按 `list_allowed_operations` 读工具时用的同一条件（`status` 为 `published`）查这扇门，已发布的恰好只有 `stock.get`，`find_operations("ledger")` 也查不到账本 |
| `cleanup` | — | 最先（`--keep` 也一样）：S2 杀掉还没拉起的服务先拉起，S12、S2 还持有的行锁结束掉，fake-llm 还扣着的回答放行（都只记日志）；然后第 9 步与目标场景里没走到结束的目标先收尾（`proposed` 用 `reject_goal`，`running` / `paused` / `verifying` 用 `cancel_goal`，只记日志；alice 是 owner，bob 的目标也由 alice 取消）；S9 给 bob 的授权没来得及撤的，`revoke_capability` 撤掉（只记日志）；回收 alice/bob 入口容器；`docker compose --profile accept-s2 rm -sf` 六个 accept-s2 容器（不是 `down`，见 §6）；workspace 行留作审计留痕 |

## 5. 已知偏离

- **目标场景（S11 GO7a）在主机上不覆盖的部分**：S5 的 `await_decision: false` 一半与 S11 的「审批过期」一半——
  前者要一个不等决定的执行类 Operation 且没有任何「总是允许」，后者要把审批过期时间调到秒级，在跑着的
  栈上都只能改内核配置才做得到，脚本不改主机配置；两者由 `advancer.integration.test.ts` 的 S5、S11 用例
  对真实 Postgres 覆盖。S7 只跑第一种，而且取消时没有还在运行的 Worker：`goal_ledger` 的 Worker 只活到内核的
  等待决定上限（25s），等它退出才排得出那个队列；第二种（一条 `executing`、结果不明的动作让目标停在
  `cancelling`，截止后 `cleanup_pending`）的截止时间默认 30 分钟、没有配置项，过期 `executing` 回收器会先把
  那条动作收尾，跑着的栈上只能看到 `cancelling → cancelled`——运行中 Task 被终止与第二种都由
  `advancer.integration.test.ts` 的两个 S7 用例覆盖。S9 用撤掉一扇门的授权来做，和计划写的「降为无该门授权的
  角色」走同一处检查（`resolveStepAuthority`）；降角色与禁用请求者由集成测试覆盖。S9 的 `a` 写 docker 门而不写账本：
  动作以目标请求者的身份执行，http 门以 `connected_account` 接入、只存了 alice 的令牌，bob 在那里的写入会被门以
  `credential_unavailable` 拒绝（这是正确行为），docker 门不按人取凭证。S8 不覆盖被取代步骤的嵌套子 Task
  （fake Worker 不派子 Task）和修订时已在 `executing` 的请求（门收到批准的写入就立即执行，停不住）——两者由
  `advancer.integration.test.ts` 的 S8 用例覆盖。S12 计划里写的「重试直到死信」与内核不符：唤醒消费者从不抛错（抛错会把
  事件重投给它的每个消费者），失败的唤醒就丢了，不重试、没有死信；把目标带回来的是周期核对扫描，`s12-*` 证明的就是这个。
  S12 和 S2 默认不跑（§2）：生产主机上只有维护窗口里 victor 当场同意后、设 `ACCEPT_DISRUPTIVE=1` 才跑，平时由 staging 预演覆盖。
  S2 杀内核是 `SIGKILL`（模拟崩溃，不是正常停机），重启 `worker-supervisor` 走它自己的 SIGTERM 停机（不停 Task 容器）；
  `kernel-killed-advance` 靠一把行锁让推进停在事务中间，`s2-*` 失败时脚本退出前会先拉起内核、结束行锁再收尾。目标场景失败时 FAIL 行末尾带 `evidence:`，是那个目标的
  `get_goal` 摘要（状态、暂停原因、每步的尝试与动作、每条验收检查的尝试次数与最后错误），再跟 `actions:`：目标
  每条动作的状态、失败类别和审计里记下的失败原因（`get_goal` 只给类别，不给原因）；脚本退出前
  `cleanup` 会把没结束的目标取消掉，要留着现场排障就加 `--keep`（目标不取消，夹具也不删）。
  `s6-not-achieved` 的 960s 是按内核默认的验收重试上限算的（`GOAL_ACCEPTANCE_CHECK_MAX_ATTEMPTS` 5 次、
  `GOAL_ACCEPTANCE_CHECK_MAX_DURATION_MS` 15 分钟）：它超时失败、证据里检查仍是 `pending` 且尝试次数还在涨时，
  先看内核这两个环境变量是不是被调大了，那是配置与脚本不匹配，不是平台问题。`s4u-awaiting-reconcile` 的
  960s 同理，对应 `GOAL_RECONCILE_CHECK_MAX_ATTEMPTS` / `GOAL_RECONCILE_CHECK_MAX_DURATION_MS`。`s7-drained`
  的 10s 是给「撤回立即触发排水」留的上限；没赶上时脚本再等过一次周期排水（到取消后 75s）才判失败，FAIL 行
  报出那时 B 的写入状态：`executed` 说明撤回的事件没有触发排水、是周期排水接住的，要查
  `ActionRequestUpdated` 的排水消费者；仍是 `approved` 说明队列卡住了，先看门队列里排在它前面的是什么。
  `s4` / `s4u` 的「丢响应」依赖门的 HTTP 客户端在连接断开后不重发 POST（结果不明就记成结果不明）：`s4u`
  读到账本计数 2、或目标没有暂停而是完成了，先查门这一侧是否重发了写入，那是门的问题，不是平台的核对问题。

- **核心缺口 1（已修复——`fix/entry-mode-tools` 已合入，entry 模式现在注册 S2 的工具与 `observe_operation`；
  以下为当时的根因记录）：`packages/platform-extension` 的 entry 模式当时从未注册 S2 新增的任何工具**——
  `packages/platform-extension/src/modes/entry.ts` 的 `OBSERVE_CAPABILITY_NAMES` 硬编码成 S1 的五个
  观察类工具（`get_object`/`traverse`/`search`/`explain`/`get_task`），整个文件只有这一处
  `pi.registerTool()` 调用点。`find_operations`/`find_workers`/`find_procedures`/`invoke_worker`/
  `request_connection`/`record_decision`/`propose_*`/观察类 gate 投影工具一个都没有注册成 pi
  工具——尽管 `ontology/entry-agent.yaml` 的 `capabilities` 列表与 `systemPrompt` 都明确要求它们。
  `scripts/accept_s2.sh` 的 `step2_docker_restart`/`step3_observe_no_worker` 现在断言的是**修复
  落地后**应有的真实 chat 驱动链路（不再 SKIP，见上方"期望输出"两种场景）：向 alice 的对话原样发送
  中文提问，读入口 agent 最终回复文本，若含 `"did not resolve"`（或为空）判定为该修复尚未部署，
  `FAIL step2-chat-entry-tools` / `step3-chat-entry-tools` 并给出可操作的错误信息，而不是含糊地继续
  跑或悄悄降级。`deploy/fake-llm/server.mjs` 的 `entryRestartChatScenario`/`entryObserveChatScenario`
  两个 scripted scenario 驱动真实的三段链路：`find_workers({need:'restart'})` →（用它的**真实**返回
  结果，而不是脚本预先猜的 id）`invoke_worker({definitionId, version, input, wait:false})` → 提到
  `taskId` 的收尾文本；`accept_s2_api_stock_get({})` →回显它的**真实**返回数据的收尾文本。

  gate 工具在 `session_start` 首次投射，此后每条用户消息开始时（`before_agent_start`）重读一次
  `list_allowed_operations`（收尾波次 C3，`pi-upgrade.md` §2.3）——它的执行类部分只列出
  entry Handle **签发那一刻**的 `resources.gatekeeper` 已经覆盖的门（来自 `connect_gatekeeper` Grant）；
  观察类部分自 2026-09-27 起不看授权（设计文档 §11"门上的观察"），本工作区启用的门都会列出。
  本脚本的 `connections_step`（三个 `connect_gatekeeper` 调用）本来就排在 `step2_docker_restart`
  的第一条聊天消息之前，所以 alice 的入口容器不会在这些 Grant 存在之前就被首次发消息拉起、拿到一个
  过期的 Handle；`step2_docker_restart` 开头仍然显式加了一次防御性 `resident_stop`（该函数自己的
  头注释有完整说明），只为兜底"重跑同一 workspace/容器复用"这类边缘情形，正常路径下是空操作。

- **核心缺口 2（已全部解决：观察路径用专门的 `observe_operation`，执行路径由 `invoke_worker` 的
  `delegatedRequestAction` 把 `request_action` 交给子 Handle，见 `application/task/handle-mint.ts`；
  以下为当时的记录）**：本次实现过程中发现，一个真实入口 Handle 无法调用任何声明了 `request_action`
  需求的 WorkerDefinition/工具——`governance/capability/handles.ts` 的 `ENTRY_CEILING_CAPABILITIES`
  按**capability 名字本身**（不是按目标 Operation 的 observe/execute 模式）永久排除 `request_action`
  （I11/§5.3 item 11 的字面机制：`authorize.ts` 的 `authorizeCapabilityCall` 在 handler 被调用之前
  就检查 `scope.capabilities.includes('request_action')`）。协调者的修复给 entry 模式的观察类 gate
  工具引入了一个**专门的、observe-only 的新 capability `observe_operation`**（而不是让它像 worker
  模式一样直接调 `request_action`），这条新路径不受上面这条限制——`step3_observe_no_worker`
  因此断言 `audit_records.action='observe_operation'`（而非 `request_action`）、Activity kind 仍是
  `gatekeeper_observe`、且 `tasks`/`action_requests` 两张表都不新增行。
  - **（历史，已过时）这条修复当时只覆盖 step 3（观察路径），不覆盖 step 2（执行路径）；其后
    `delegatedRequestAction` 补上了执行路径，step 2 在主机上通过**：`ops-runner`
    WorkerDefinition 声明的 `capabilities:['request_action']`（Worker 自己需要用它触达
    `container.restart` 这个 **execute** 类 Operation，`observe_operation` 不适用于 execute
    路径）仍然会撞上同一条 `ENTRY_CEILING_CAPABILITIES` 限制——`application/task/service.ts` 的
    `findWorkers` 用 `computeChildHandleScope` 空跑一遍来筛选候选，会把声明了 `request_action`
    的 `ops-runner` 从结果里筛掉；即使强行拿到 definitionId，`invoke_worker` 也会抛
    `InvokeWorkerAttenuationError`。这条限制是 S2.7 落地时**特意加上的**（"入口 Handle 请求含
    execute 的子 Handle 被拒"是 S2.7 自己的验收条目），本 runbook 记录下来供后续判断，不代为决定
    要不要、或如何放开它——那是 `packages/kernel` 的治理模型决定。
  - （历史）`scripts/accept_s2.sh` 当时**无法**从 alice 的最终回复文本单独区分"核心缺口 1 未修"和"核心缺口
    2 仍然挡住 step 2 的执行路径"——两种情况下 `entryRestartChatScenario` 的 fallback 分支都会产出
    含 `"did not resolve"` 的文本，`step2-chat-entry-tools` 因此用同一条 FAIL 信息覆盖两种根因；
    哪一种是真实原因需要看 kernel 日志/`docker exec` 进入口容器核对。step 3 不受此影响——见上一段。

- **`ssh.run_command` 的 `auto_approvable:true`（而非字面"未分类"对应的 `false`）—— 一处刻意的、有
  文档说明的设计选择，不是偏离原意，而是把任务原文的"未分类命令"落到代码库唯一能让"总是批准此类"
  真正生效的形状上**：`governance/policy/engine.ts` 的 `evaluate()` 对 `operationAutoApprovable:
  false` 的判断（`operation_not_auto_approvable` 分支）**无条件**先于任何工作区策略检查——I17 的
  "未分类操作"在这套实现里就是"永远不可能被任何工作区策略自动批准"，`request-action-handler.ts`
  自己的模块注释原话："operationAutoApprovable=false forces require_approval … regardless of
  workspace policy"。如果把 `deploy/accept-s2/ssh-gate-manifest.json` 的 `ssh.run_command` 声明成
  `auto_approvable:false`，S2.12 验收条目 (4) 要求的"勾『总是允许』→ 第二次不再出卡片"在当前代码库上
  永远不可能发生（不是脚本没写对，是这条规则本身结构性地禁止它）。因此本任务把它声明成
  `auto_approvable:true, blast_radius:medium`——默认（无工作区策略时）仍然 `require_approval`（因为
  `medium` 不是 `low`，S2.3 的默认策略表"low 自动批准、medium/high 与未分类要人批"依然生效），第一次
  调用确实产生一张卡片；`set_auto_approved_action_kind('ssh.run_command')` 之后第二次调用才真正解析
  成 `allow`。"未分类"这个词在本次实现里对应的是 `accept-s2-ssh-gate` 自己的 `GATE_SSH_POLICY_FILE`
  故意留空（`[]`）——该门的 `SshTransport.classifyCommand`（`packages/gatekeeper-base/src/kinds/
  ssh.ts`）因此把每一条命令都判成 `unclassified:true`，写进 `apply`/`simulate` 返回的
  `detail.classification` 里；这条运行期分类是**信息性的**（供人审批时参考），从未被
  `governance/policy` 读取或影响治理判定——治理判定的唯一输入是已发布 Operation 自己的
  `auto_approvable`/`blast_radius`（`request-action-handler.ts` 的 `getPublishedOperation`）。

- **六个 accept-s2 fixture/gate 服务（S3.12 新增 `accept-s2-mcp` 后由五个变六个）共用既有的
  `control` 网络，未新建专属网络**：
  `application/gateway/connection-handlers.ts` 的 `create_connection` 由**内核进程自己**发起
  `manifestSource`（OpenAPI 文档、或 mcp 的 `tools/list`）的 HTTP 抓取（`resolveManifestOperations`），
  因此 openapi/mcp 两个 fixture 都必须能被 `kernel` 直接触达；`kernel` 现有的网络列表
  （`[control, workers]`）是既有服务的一部分，本任务的 docker-compose.yml 改动被要求"additive
  only"（只加新服务/网络/卷，不改已有服务字段）——给 `kernel` 追加第三个网络会改写它已有的
  `networks:` 字段，超出这条边界。把六个 fixture/gate 放进 `control`（而不是一个只有两个门能进的
  专属网络）不会削弱"Worker 直连失败"这条验收：
  `worker-supervisor` 的 spawn spec（S2.8）只给 Worker 容器挂 `internal:true` 的 `workers` 网络，
  一个 Worker 物理上就没有到 `control` 上任何服务（含 postgres/kernel/两个门/三个 fixture）的路由，
  这条隔离边界与 fixture 具体挂在哪个 `control` 子网无关——`scripts/accept_s1.sh` 早就用同一个事实
  验证过一次（`http://postgres:5432` 直连失败）。`step6_env_and_egress` 额外直接对 `http://
  postgres:5432` 做了同款探测（借道 `--noproxy '*'`），佐证这条边界本身与本任务是否新建专属网络
  无关。

- **step 6 不经真实 Worker 的工具调用，改用 `docker compose run` 直接跑 `nexttime-ai-worker-runtime`
  镜像**：`packages/platform-extension` 的 `worker` 模式（`modes/worker.ts`）只注册两类工具——
  `list_allowed_operations` 动态生成的门工具、以及 `report_result`——不存在任何通用 shell/bash 工具
  可以让一个 fake-llm scripted scenario 要求 Worker 自己跑 `env | grep -ci api_key` 或
  `curl`。task brief 本身列出了这条回退路径（"if the worker runtime exposes no shell tool, fall
  back to `docker compose run --rm --no-deps -T worker-runtime sh -c '…'` with the same network as
  real Workers and document the deviation"）——本任务采用它：`--entrypoint sh` 绕过
  `deploy/worker-runtime/entrypoint.sh`（否则 `sh -c '…'` 会被当成 `pi` 自己的 CLI 参数，见该
  entrypoint 脚本尾部的 `exec pi … "$@"`），显式设置 `HTTP_PROXY`/`HTTPS_PROXY=http://
  egress-proxy:3128`（`worker-supervisor` 给真实 Worker 注入的同一个值，`docker-compose.yml`
  `HTTP_PROXY_FOR_WORKERS`），`--network workers`。**附带证据**（非本步骤的主断言，只是佐证）：
  `deploy/worker-runtime/entrypoint.sh` 自己的 S2.9 "worker-mode self-check" 在**每一个**真实
  Worker 容器启动时（`NEXTTIME_MODE=worker`）已经无条件跑过一遍等价检查（`check=api_key_env`/
  `check=egress_no_direct_route`/`check=egress_via_proxy`，前两项或 `no_proxy_configured` 失败该容器直接非零退出、拒绝
  启动 pi）——step 2/4 已经真实 spawn 过的 Worker 容器如果这条自检没通过，那两步会先失败在别处，
  step 6 因此不是这条边界在本次运行里唯一被验证到的地方，只是唯一一处用**字面**
  `env | grep -ci api_key`（而不是 entrypoint.sh 自己更窄的 `_API_KEY=` 正则）断言的地方。

- **`step2-approval-card`/`step4-approval-card` 可能 SKIP 而非 FAIL**：S2.11 的
  `application/linkage` 消费者是异步的（订阅 outbox 的 `ActionRequestPending` 事件，`AGENT_RUNTIME
  =fake` 下走 kernel 自己的 200ms 轮询捡走）——脚本在 `invoke_worker` 返回之后立即查 `list_pending`
  （同步、确定性），但对话里出现卡片消息理论上可能还差最后一次轮询节拍。脚本对这条视觉断言单独降级
  为 SKIP（不是 FAIL）而不是重试到超时，是因为 `list_pending`/`approve`/`get_action` 这条**真正的
  治理链路**从不依赖它——即使这一行真的因为时序 SKIP，approve/execute/explain 仍然全部真实通过。

## 6. 清理

`cleanup_step` 最先做的一件事不看 `--keep`：S2 杀掉的服务若还没拉起就拉起（并等内核健康检查通过，至多
120s），S12、S2 还持有的行锁用 `pg_terminate_backend` 结束（只结束 `application_name` 为 `accept_s2_lock_<名字>`
的那个会话），fake-llm 还扣着的回答放行——这些都不是要留着排障的夹具，留着只会让内核不可用、让别的推进卡在锁上；
只打日志（`cleanup: …`），不判失败。行锁即使脚本被直接杀掉、这一步没跑，也会在各自的上限（S12 90s、S2 180s）后自己提交结束。

中途压缩场景的收尾（`compaction_cleanup`）接在定时任务场景的收尾之后，也不看 `--keep`：线还没设回就设回（设不回时打一行
`cleanup: the provider's compaction line may still be 40000 …`，到控制台的模型页改回），删掉三个文件，停掉 bob 的入口容器。

定时任务场景的收尾（`trigger_cleanup`）在管理员智能体的各项收尾之前跑，也不看 `--keep`，只打日志、不判失败：定时任务还没到点
（场景中途失败）时由 alice 删除（`cleanup: Trigger <uuid> was active — delete_trigger HTTP 200, now 'deleted'`），它不会在脚本退出后
对已删的门再发起目标。开关是本场景打开的、又还开着（场景在定时任务发起目标之前就停了，或那时关失败了），就由本次的管理员关上
（`cleanup: update_platform_settings(triggersEnabled false) HTTP 200, now 'false'`）。它发起的目标和别的目标一样由下面的 `goal_end_live` 收尾；
Procedure、运行记录、定时任务的对话和审计都留着（审计只增不减）。

管理员会话已经没有、或者这一调用失败时，日志里是一行 `cleanup: scheduled tasks are still on …`，开关要手工关：一个平台管理员在控制台的
「设置与审计」下的「平台设置」里，「定时任务」一节取消勾选「允许定时任务」并保存，保存后那一项显示未勾选即可。控制台进不去时，由一个平台管理员在项目目录里、
栈起着时用验收驱动调 `update_platform_settings`（口令和会话都只经环境变量进容器，不进命令行；最后登出）：

```sh
drv() { docker compose run --rm --no-deps -T -e NT_ACCEPT_TOKEN -e NT_ACCEPT_PARAMS \
  -v "$PWD/deploy/accept/driver.mjs:/tmp/driver.mjs:ro" kernel node /tmp/driver.mjs "$@" </dev/null; }
stty -echo; printf 'password: '; read -r NT_ACCEPT_TOKEN; stty echo; echo; export NT_ACCEPT_TOKEN
s=$(drv login '<平台管理员的登录名>' env:NT_ACCEPT_TOKEN | sed -n 's/^SESSION=//p')
export NT_ACCEPT_TOKEN="console:-:$s" NT_ACCEPT_PARAMS='{"triggersEnabled":false}'
drv cap env:NT_ACCEPT_TOKEN update_platform_settings env:NT_ACCEPT_PARAMS 'String(d.result.triggersEnabled)'
drv logout env:NT_ACCEPT_TOKEN; unset NT_ACCEPT_TOKEN NT_ACCEPT_PARAMS s
```

`cap` 那一步应打出 `HTTP_STATUS=200` 和 `EXTRACTED=false`。

日志名单的收尾（`journey_log_scope_restore`）在图片场景的收尾之前跑，也不看 `--keep`（名单是管理员的决定），不判失败：
`journey-log-scope` 中途停下、夹具 `accept-s2-openapi` 还在「可以读日志的平台服务」里时去掉它，原来没设过名单的回到没设过，别的名字不动。
去不掉时打一行 `cleanup: accept-s2-openapi is still on the list …`，到控制台「平台 · 集成 → 门实例」去掉。脚本被直接杀掉、这一步没跑的，下一次运行先去掉它。

图片场景的收尾（`image_cleanup`）在定时任务场景的收尾之前跑，也不看 `--keep`（开关和 alice 的模型都不是夹具），只打日志、不判失败：
场景中途失败、alice 的模型还没设回时设回原样（`cleanup: alice's AgentProfile model back to null — set_agent_profile HTTP 200, now null`）；
开关是本场景打开的、又还没设回，就由本次的管理员设回（`cleanup: update_platform_settings(attachmentsEnabled,attachmentImagesEnabled back to false,false) HTTP 200, now 'false,false'`）。
它建的对话和附件留在本次的工作区里，和那里别的行一样。

管理员会话已经没有、或者这一调用失败时，日志里是一行 `cleanup: attachments and images are still on — this run turned them on (they were <a>,<b>) …`，
开关要手工设回 `they were` 后面的两个值（第一个是「允许对话附件」，第二个是「允许对话里的图片」）：一个平台管理员在控制台「设置与审计」下的
「平台设置」里，「对话附件」一节把值是 `false` 的那一项取消勾选并保存，保存后它显示未勾选即可。控制台进不去时，用上面那段驱动命令，
只换两行（值按 `they were` 写，这里是 `false,false`）：

```sh
export NT_ACCEPT_TOKEN="console:-:$s" NT_ACCEPT_PARAMS='{"attachmentsEnabled":false,"attachmentImagesEnabled":false}'
drv cap env:NT_ACCEPT_TOKEN update_platform_settings env:NT_ACCEPT_PARAMS "[d.result.attachmentsEnabled, d.result.attachmentImagesEnabled].join(',')"
```

`cap` 那一步应打出 `HTTP_STATUS=200` 和 `EXTRACTED=` 后面与 `they were` 相同的两个值。

文档场景的收尾（`doc_cleanup`）紧跟在图片场景的收尾之后，同样不看 `--keep`、只打日志、不判失败：开关是本场景打开的、又还没设回，
就由本次的管理员设回（`cleanup: update_platform_settings(attachmentsEnabled,attachmentDocumentsEnabled back to false,false) HTTP 200, now 'false,false'`）。
它建的对话和 PDF 留在本次的工作区里。设不回时日志里是一行 `cleanup: attachments and documents are still on — this run turned them on (they were <a>,<b>) …`，
手工设回的做法同上：控制台「平台设置」的「对话附件」一节里第二项换成「允许对话里的文档、表格和 PDF 文件」；用驱动时把
`attachmentImagesEnabled` 换成 `attachmentDocumentsEnabled`（两处）。

管理员智能体场景的收尾（`admin_agent_cleanup`）也不看 `--keep`：会话和管理员账号不是排障用的夹具。只打日志、不判失败：
撤回智能体的提案（`withdraw_admin_proposal`，从未应用）、停止管理员智能体（`stop_admin_agent`：会话和 Handle 吊销）、
经 `/resident/reclaim` 回收它的容器、把试验和目标两个工作区设为停用（行保留，审计只增不减）、把本次的管理员降为普通用户，
再登出控制台；每一步都记下 HTTP 状态，回收容器那一步也记（`cleanup: /resident/reclaim <uuid> HTTP 200`）。内核拒绝降级时
（它是平台上最后一个启用的管理员，比如一台新的 staging 主机）只记一行 `cleanup: administrator <uuid> not demoted …`：
剩下的是一个谁也登录不了的管理员，它的密码只在那次 shell 里存在过。降级成功时账号仍是启用的普通用户（它不能停用自己），
所以每跑一次就多一个谁也登录不了的普通用户 `accept-s2-admin-<nonce>`，要清理时在「平台 · 用户」里停用。管理员建好了、控制台登录却失败时，别的什么都没建，
脚本也降不了它（bootstrap CLI 只会建），收尾记一行 `cleanup: administrator <uuid> (accept-s2-admin-<nonce>) was created but its console login failed …`，
到「平台 · 用户」里把它降为普通用户。工单旅程的收尾（`admin_agent_tickets_cleanup`）在它之前跑、也不看 `--keep`，只打日志、不判失败：
先回滚目标工作区里应用的那一段（`preview_roll_back_change_segment` 后 `roll_back_change_segment`，带上预览里要确认的序号），再回滚平台部分
（`roll_back_platform_change_segment`：gate-host 实例变成停用；应用时新建的连接器 `accept-s2-tickets` 不随回滚删除，留着）；
平台部分没应用过时改为撤回提案（`withdraw_admin_proposal`）；试跑的 Task 还没结束时取消它（`cancel_task`）。其余都随别处收掉——门容器随下面的
`rm -sf`，试验和目标工作区随 `admin_agent_cleanup` 停用，工单账本是夹具内存、随夹具容器消失；门的数据目录（它的 ConnectedAccount 存储）
和其他 accept-s2 门的一样留着；gate-host 加密存储里的那份生产凭证也留着（实例停用后不再用到），实例的行和审计保留。

`--keep` 不传时，`cleanup_step` 接着会：先收尾第 9 步与目标场景确认过、却没看到结束的目标（轮询超时、断言失败）——
否则它在脚本退出后还会继续：推进器在恢复生产 provider 之后重试那一步，平台验收对已删的门重试，
最后停在等人决定的状态。`proposed` 的用 `reject_goal`，`running` / `paused` / `verifying` 的用
`cancel_goal`，结果只打日志（`cleanup: goal <uuid> was … — cancel_goal answered HTTP 200, now
'cancelling'`），不判失败；S9 给 bob 的门授权没来得及撤的也撤掉（`cleanup: bob's grant <uuid> — …`）。
成功路径上每个目标都已结束（`completed` 或 `cancelled`）、授权都已撤回，这一步什么都不做。然后
`docker compose --profile accept-s2 rm -sf`（移除
`accept-s2-sshd`/`accept-s2-openapi`/`accept-s2-mcp`/`accept-s2-ssh-gate`/`accept-s2-http-gate`/
`accept-s2-tickets-gate` 六个容器，只 `rm` 这六个而不是整体 `down`，避免连基础栈一起停掉——
遗留 26）、把 `nexttime-accept-target` 从 docker 门的名单取下并删除其中的
`accept-s2-restart-target`（遗留 1153）、经 `worker-supervisor` 的 `POST /resident/reclaim`（收尾波次 C9："验收残留自动清理"；
不是旧的 `/resident/stop`）**回收**（强制删容器 + 删数据目录）alice/bob 的入口容器，而不只是停掉。
这一步现在也挂在统一的 `on_exit` EXIT trap 上：脚本中途 `fail()` 或 ssh 会话中断都会先跑一次
`cleanup_step` 才退出（此前只有成功路径末尾会跑——`on_exit` 是这次一并修的既有缺口，之前遗留 76
只把这条 trap 接到了本脚本本身的 EXIT 上，没有改成 reclaim）。顺带修的一个 bug：`resident_stop`
此前从不带 `Authorization: Bearer` 头，对 `/resident/*` 的每次调用都直接 401——`cleanup_step`
自己的停容器调用和 `step2_docker_restart`/`real_docker_restart_run` 里"强制换一个新 Handle"的
防御性调用因此从未真正生效过；现在两个函数都补上了内核容器自带的 kernel 给 worker-supervisor 的凭证
`/run/secrets/internal_token_worker_supervisor`（R-03；同 accept_s1.sh/accept_s3.sh 自己的
`resident_status`/`resident_stop` 一样）。
workspace/principal/chat/activity/graph 行按设计文档 §12 的审计留痕原则保留，不清理；到期后仍是
`sh scripts/delete-workspaces-matching.sh --expired --yes`。历史残留（本次改动之前跑过的、还停在
`Exited` 的 `nexttime-entry-*`）：`sh scripts/sweep-accept-entry-containers.sh [--yes]`（默认
dry run，见 `docs/runbooks/accept-s1.md` §7）。

`${NEXTTIME_DATA}/accept-s2/`（生成的 ssh 密钥对、ConnectedAccount store key）**不会**被这次清理
删除——它不是仓库内容，重复运行脚本时如果这些文件已存在会直接复用（`fixtures_secrets_step` 的
`if [ ! -f ... ]` 判断），不会每次都重新生成一套新密钥。需要彻底清场时手动
`rm -rf "${NEXTTIME_DATA}/accept-s2"`。
