# Runbook：staging-rehearsal（云端发版预演）

对应脚本：`scripts/staging-rehearsal.sh`；调用方：`.github/workflows/staging.yml`。
前置阅读：`docs/runbooks/release.md` §3（主机上的 `apply-release.sh`）、
`docs/runbooks/host-accept-real-model.md`（`--real` 模式）。

## 1. 目的

在一台**一次性**的 Docker 主机（GitHub-hosted runner）上，把"生产主机今天在跑的发布版 → 本次要上
的版本"完整走一遍，结论是：**这个提交能在生产现状之上 apply，并且在那里通过 S3/S1/S2/S4**。

它是主机 apply 之前的预发环境，不是主机 apply 本身：主机上的 apply、主机验收记录、回滚决定仍然
在生产主机上做（见 §5"仍然只能在生产主机上做的事"）。

## 2. 它做了什么（与生产主机的对应关系）

| 步骤 | 预演里怎么做 | 生产主机上对应的是 |
|---|---|---|
| gVisor | 与生产主机同样注册 `runsc`（`runtimeArgs: ["--network=host"]`） | 主机 `/etc/docker/daemon.json` |
| preflight | 目标版本的 `host-preflight.sh`；内核没有 IPv6 时另查 `--from` 与 `--to` 两个版本的 docker-socket-proxy 都只绑 IPv4（`DISABLE_IPV6`，遗留 1219） | `host-preflight.md` |
| 检出 | 本仓库的本地克隆，停在 `--from` tag | `host-checkout.md` |
| 主机初始化 | `--from` 版本自己的 `host-bootstrap` / `host-env-init` / `host-llm-proxy-init` / `gen-handle-keys` / `derive-internal-tokens` | `README.md` ① |
| `.env` | `KERNEL_BIND_ADDR=127.0.0.1`、文档网段 `203.0.113.0/24` / `203.0.114.0/24`、`WORKER_RUNTIME`、`COMPOSE_FILE` 加 staging overlay | 主机自己的 `.env` |
| 镜像 | `--from` 的 `pull-images.sh`（cosign 验签） | `apply-release.sh --pull` |
| 预拉探针（遗留 137） | **目标版本**的 `pull-images.sh --prefetch <from>`，对象是刚装好的 `--from` 镜像：每个都必须"已在、不重拉"，照样验签，`org.opencontainers.image.revision` 必须等于 `--from` 的 commit（`STEP prefetch-probe ok …`）。PR / main 的源码构建目标也跑这一步，因为只有 `--from` 的镜像是发布过的 | 维护窗口前的预拉 + `apply-release.sh --pull` 里的拉取 |
| 迁移 | `migrate.js` | 同 |
| 运营者一次性状态 | 建 `staging` 工作区；`ops-assets-v1/v2` 放进 `config/ontology/` 并 `seed-domain-pack`；`issue-service-handle` 写采集器 token；`config/egress-sources.json` 交给 uid 10001；docker 门实例 `discovered → enabled` | `add-domain-pack.md`、`host-collector.md` §1–2、`host-worker-runtime.md` §4、集成页启用门实例 |
| 基线 | `--from` 自己的 S3 → S1 → S2 → S4（让待测迁移面对非空表，也证明这台主机本身等价） | 主机上次发版时的验收 |
| apply | 与 `release.md` §3 同一入口：`git show <to>:scripts/apply-release.sh` 取出**目标版本自己的**副本，在检出根目录跑 `sh <副本> [--pull] <to>`：dump → 检出 → 镜像（tag：先 `sh <副本> --prefetch <to>` 预拉，apply 的拉取随后全部复用、只重新验签，`STEP apply images <n> of <m> reused from the prefetch`；否则源码构建）→ 迁移 → up → 目标版本 S3 → S1 → S2 → S4 → backup / 保留策略。预演脚本 `export ACCEPT_JOURNEYS=1`，目标版本的 S2 因此在 Docker 里埋六个已知状态的容器并跑假模型的旅程场景（`host-accept-s2.md` §2）；`export ACCEPT_DISRUPTIVE=1`，目标版本的 S2 因此也跑会中断服务的目标场景 S12、S2（锁行、杀内核、重启 worker-supervisor）；`export ACCEPT_LEAVE_CHECKPOINT=1`，S17 因此留下一个等人决定的检查点，S18 留下一个被检查拦在第一步之前的目标，S19 留下一个读数对照检查得不到回答的目标。`--from` 的验收也留下过的（它带 S17 时），apply 之后必须还在等，记 `STEP checkpoints-upgrade ok`，否则 `RESULT failed-at=checkpoints-upgrade`；目标版本带管理员智能体场景时，预演在 `secrets/kernel.env` 里追加 `ADMIN_AGENT_ENABLED=1` 并 `export ACCEPT_REQUIRE_ADMIN_AGENT=1`，S2 用真 pi 在管理员容器里提一份管理员提案，并在同一个试验工作区里走一遍工单旅程（接入测试工单系统、起草并试跑一个 Worker，再经管理员提案带进目标工作区、应用并验证，AA5c），再把应用的那一段导出成能力包、放进 `config/packs/`、在第三个工作区安装并验证（AA5d-4），内核没开就 FAIL。预演还 `export ACCEPT_TRIGGERS=1 ACCEPT_ATTACHMENTS=1`：定时任务、图片与文档场景在平台开关关着时也跑（本次的平台管理员打开、跑完设回）；文档场景先只读地核对 `attachment-parser` 容器（在跑、无网络、默认运行时、限值），再传一个 PDF 让它读、读一次线程数——从主机当前版本升上来跑这一遍，就是附件解析服务设计（`docs/attachment-parser-design-2026-12-11.md` 第 11 节）要的升级演练，不带真实模型 | `release.md` §3；主机上这些场景默认不跑：S12、S2 只在窗口里 victor 当场同意后跑，管理员智能体场景只在维护者打开开关后跑，定时任务、图片、文档场景在平台开关关着时只在维护者当场同意后设对应的 `ACCEPT_*` 才跑（`host-accept-s2.md` §2） |
| 接入演练（遗留 1185） | apply 之后跑目标版本的 `scripts/drill-connect-ssh.sh --disposable-host --keep`：从目标版本的内核镜像取启动器显示的清单原文，逐字照做接一个假的 SSH 系统，成员的第一次只读调用必须成功；再把策略清空、重启门，平台必须显示 `misconfigured` 并列出被拒的操作，放回去后恢复 `ok`。任何一步不对就是 `RESULT failed-at=connect-ssh`。接进来的门留着，它是本机叠加文件里的服务，不在任何发版里；回滚演练只回代码后看它是否还在跑、是否换到了 `--from` 的镜像（`STEP rollback-local-gate ok` 或 `NOTE`，不算失败） | 维护者照启动器接入自己的系统，`add-gatekeeper.md` §4b、§10.2 |
| 控制台 file probe | 一次性平台管理员经 caddy 登录 → `issue_llm_admin_token`；假供应商写进 `config/llm-providers.yaml`、假 key 文件放进 `secrets/llm-provider-keys/`，llm-proxy 须列出它（`source: file`、读到 key）且 `gen-models` 输出它，随后恢复原样（零 token） | `README.md` ①、`host-env-init.sh` |
| 只回滚运行时镜像（目标版本换了 pi、且新旧镜像运行时契约相同时自动跑） | 旧镜像的 tag 写进 `.env` 的 `WORKER_IMAGE_ALLOWLIST`、重建 worker-supervisor → 临时管理员 `set_active_runtime_image` 切到 `:pi-<旧版本>` → 目标版本的 S1 跑在旧镜像上，并从两个入口容器读出它们确实是旧 pi → `rollback_runtime_image` 换回来、`roll_entry_containers` 停掉旧容器（`STEP runtime-rollback …`）。任何一步不对就是 `RESULT failed-at=runtime-rollback`；不满足条件时打印 `STEP runtime-rollback skipped — …` 和原因 | `pi-upgrade.md` §7 |
| 真实模型（可选） | 走控制台路径加供应商（管理员登录 → `issue_llm_admin_token` → `/api/llm-admin` 建供应商、设 key → llm-proxy 重写 models.json → 控制台"测试"）→ `accept_s2/s3.sh --real` | `host-accept-real-model.md` |
| 回滚演练（默认开，`--no-rollback-drill` / 输入 `rollback_drill` 关） | 前面全部通过后：① 只回代码——先 `docker compose rm -sf` 目标版本的 `docker-compose.yml` 有、`--from` 的没有的服务（`STEP rollback-code orphans …`，`scripts/lib/rollback-orphans.sh`；本机叠加文件里的服务不算；不删的话它们成了 `--from` 项目的孤儿容器，compose 每条命令都在 stderr 打警告，读 stderr 的验收步骤会因此失败，被误报成代码在新 schema 上不通过，遗留 1098），再 `git show <from>:scripts/apply-release.sh` 取 `--from` 自己的副本，先 `--prefetch` 再 `--pull <from>`（`release.md` §5 的回滚就是按 §3 切回上一版），`--from` 的 S3/S1/S2/S4 跑在目标版本的 schema 和验收留下的数据上（不跑会中断服务的场景）；那次验收只读它自己新建的工作区，所以通过之后再让 `--from` 的内核把库里留下的目标逐个读一遍，和存着的计划比字段（`scripts/lib/rollback-goals.sh`）：目标版本写了 `--from` 不认得的计划，就在这里露出来。两样都过记 `STEP rollback-code ok`，行尾写明读了几个目标、计划里有哪些字段；有一样不过记 `STEP rollback-code NOTE …`，**不算失败**，是 `release.md` §6 可逆性在真实数据上的证据（`reversibility-probe.yml` 只在空库上问）。接着看目标版本留下的、还在等人决定的检查点：仍在等，或者被不认得检查点的 `--from` 把目标暂停为「需要决定」而请求没动，记 `STEP rollback-checkpoints ok`；别的结果记 `NOTE`，同样不算失败。被检查拦在第一步之前的目标（RS2）也看一遍：在不认得这些检查的 `--from` 下仍然暂停为「需要决定」、没有一步建过 Task，记 `STEP rollback-held ok`，否则记 `NOTE`。读数对照还在等的目标（OC-1）同样看一遍，切代码前先列出来，那时已经暂停的不算：在 `--from` 下暂停为「需要决定」、那一步仍在等验收、它的检查没做就作废，记 `STEP rollback-readings ok`，否则记 `NOTE`。这三样，目标版本的 S2 日志说留了一个而演练没找到，也是 `NOTE`：那是名单取错了，什么也没看到。② 再恢复数据库——用 `--from` 的 `restore.sh --target-db nexttime --i-know` 把目标 apply 自己的 pre-upgrade dump 恢复到线上库，再跑 `--from` 的 S1；**失败即 `RESULT rollback-restore-failed`** | `release.md` §5 回滚；`backup-restore.md` 从备份恢复；以前只有主机上手动的 `drill-upgrade.sh` |

staging overlay（写在数据目录 `staging/docker-compose.staging.yml`，不在检出里，所以对 from / to
两个版本都生效）只做一件事：把 `gatekeeper-ragflow` 移到一个不启用的 profile——预演环境没有
RagFlow 上游，它会因 `RAGFLOW_BASE_URL` 未设一直重启。验收脚本自己用显式 `-f` 起服务，不读
overlay，这不影响它们（它们从不启动 RagFlow 门）。

非 tag 的目标（PR、main）会得到一个本地、从不推送的 tag `vA.(B+1).0-staging.<sha>`，因为
`apply-release.sh` 只接受 tag；脚本退出时删除。`KERNEL_VERSION` 因此显示这个 tag，仅展示用。

## 3. 怎么跑

### 3.1 自动触发

PR 改到发布路径（`packages/kernel/migrations/**`、`docker-compose.yml`、
`scripts/{apply-release,pull-images,build-images,host-*,accept_s*,staging-rehearsal}.sh` 及它们调用的
脚本（`check-backup-freshness`、`check-caddy-log-redaction`、`check-docker-proxies`、`drill-connect-ssh`、`journey-prompt`、`journey-recheck`、`prune-images`、`delete-workspaces-matching` 等）、`scripts/lib/**`、
compose 构建或挂载的 `deploy/{accept,accept-s2,backup,caddy,docker-proxy-collector,docker-proxy-gate,fake-llm,update-feed,worker-runtime}/**`、
本 workflow）时自动跑。这份清单由 `scripts/guards/staging-paths.mjs` 按依赖闭包核对（`pnpm ci:guards`
与 CI `quality`），漏一个就红。产品代码（`packages/`、`gatekeepers/`、`collectors/`）不触发：它们每个 PR
都过 `ci` / `e2e`，上生产前再由 tag 预演覆盖。例外是 `packages/shared/src/packaged-gate.ts`：它是接入演练逐字照做的
清单，单元测试看不出缺了一步。自动运行的 from = 目标之下最新的
`vX.Y.Z`，to = PR 合并提交，带基线。不是 required check，但审查线程按"全部检查绿"规则等它。
同一 PR 的新推送会取消它上一轮；每次手动触发自成一组，不会被任何推送取消。
main push 不触发：main 只经 PR 合并前进，分支保护（strict）要求 PR 与 main 同步，PR 最后一轮
已经预演过落到 main 的那棵树；上生产前的关口是对发版 tag 的手动预演（`release.md` §1 第 5 步）。

### 3.2 手动（workflow_dispatch）

Actions → `staging` → Run workflow：

| 输入 | 含义 |
|---|---|
| `to` | 空 = 选中的分支头；`vX.Y.Z` = 已发布 tag，用已签名镜像（`--pull`）预演发版本身 |
| `from` | 空 = `to` 之下最新 tag（即生产当前版本，前提是生产没落后） |
| `worker_runtime` | `auto`（preflight 结论）/ `runc` / `runsc`——**与生产主机 `.env` 保持一致** |
| `seed` | 默认开；关掉省一轮基线时间，但迁移只面对空表 |
| `real_model` / `runs` / `real_scope` | 见 §4 |

### 3.3 本地（任何一次性 Linux + Docker 主机）

```bash
# 以 root，在本仓库完整克隆（含 tag）的根目录
sh scripts/staging-rehearsal.sh --disposable-host --from v0.42.0 --to HEAD --work /srv/staging
```

脚本拒绝已有 `nexttime-ai` 容器的主机和非空的 `--work`。**不要在生产主机上跑。**

## 4. 真实模型回归

只在手动触发且 `real_model: true` 时跑，job 进入 `staging-real-model` environment。一次性设置
（仓库 Settings → Environments）：

1. 新建 environment `staging-real-model`，Deployment branches 限制为 `main`，**不设 required reviewer**。
   这是有意的取舍（2026-10-09 维护者决定）：真实模型回归要能长期自动跑，不依赖人工点批准。花钱的边界由系统
   控制兜住，而不是靠审批：①只能从 main 触发（environment 的 deployment branch，`plan` 再核对 `GITHUB_REF`）；
   ②被测版本只能是存在的 `vX.Y.Z` tag 或 main 上的提交（见下）；③`runs` ≤ 10；④触发者填写的每个验收工作区
   每日 token 配额 `token_budget`（见"成本上限"），只接受 1–10000000 的整数——内核把 `0` 当作不限额，`plan`
   直接拒绝 `0`、负数、小数和超出上限的值（`staging-rehearsal.sh` 自己也拒绝）；⑤同一时间只跑一个真实模型
   run：`plan` 发现本 workflow 还有未结束的 `+ real model` dispatch 就失败。
   这几道都只管单次运行：每次 run 都是全新的 runner 和数据库，"每日"配额每次都从零算。多次先后运行的累计
   花费没有平台侧上限，靠供应商账户侧的额度或消费限制兜底。
2. 在该 environment 下加三个 secret：
   - `STAGING_LLM_PROVIDERS_YAML`：一份完整的 `llm-providers.yaml`（格式见
     `config/llm-providers.example.yaml`；`upstream_base_url` 必须是公网可达的——runner 到不了内网）；
   - `STAGING_LLM_PROXY_ENV`：每个 `api_key_env` 一行 `NAME=value`（允许 `export ` 前缀、引号和行尾 ` # 注释`）；yaml 只有一个
     `api_key_env` 时也可以只放 key 本身。开跑前先校验——缺哪个名字就以计数报错退出，不打印名字和值；
   - `STAGING_REAL_MODEL`：`<provider/model>`，必须是上面 yaml 生成的 `models.json` 里的 id。
3. 从 **main** Run workflow，勾 `real_model`，`runs` 填 3（冒烟）或 10（每次发版的例行回归，上限 10）。
   再勾 `extended` 会加跑 `accept_s2.sh --extended` 的六个场景（`host-accept-real-model.md` §4），
   花费约三倍，job 超时相应从 180 放宽到 330 分钟。
   `real_scope` 选跑哪一组：`regression`（默认，上面这些场景加 S3）、`journeys`（只跑三条只读旅程、一条定时监控的整条链、一次评审校准和一个先看过再继续的目标，
   `host-accept-real-model.md` §10）、`both`（两组都跑）、`thin-prompts` / `thin-prompts-skill`（技能筛查的两组，只在比较技能时手动跑，
   `host-accept-real-model.md` §11）、`documents`（只问对话里的三份 PDF，`host-accept-real-model.md` §12）、`house-rule` / `house-rule-skill`（本地约定的巡检的两组，同上，§13；不勾 `real_model` 时用假模型跑同样的世界，不花钱）。除 `regression` 外，job 超时都放宽到 330 分钟；`extended` 只加在回归上，
   和不含回归的几个一起选会被 `plan` 拒绝；`to` 早于对应场景的版本，也由 `plan` 拒绝。
   job 超时按最坏情况估，不按通常情况（遗留 587）：`runs=10` 时，#899 加的三个场景每次都等到各自的时限，
   最坏约 180 分钟（goal 10 × 300 s、eval_trial 10 × 600 s、eval_draft 1800 s），`choose_goal` / `choose_goal_again`
   最坏再加约 100 分钟（20 × 300 s，另有收尾），三个文档问题最坏再加约 120 分钟（30 × 240 s），再加上原有场景和升级，
   会超过不带 `extended` 时的 180 分钟。通常远用不了这么久：2026-11-01 `runs=10` 那次，整个 rehearsal job
   约 57 分钟，其中真实模型阶段约 18 分钟。job 因超时被取消时，先看是哪个场景一直在等，再决定是减 `runs`
   还是勾 `extended` 换 330 分钟的上限。

被测版本受限：`to` 只能是存在的 `vX.Y.Z` tag（只核对格式与 tag 存在，不核对是否为 GitHub Release、是否在 main 上）或已经在 main 上的提交（留空 = main 头），否则 `plan`
job 直接失败，不进入 environment。`plan` 不在 environment 里，先于真实模型 job 跑完：run 名称与它的 job 摘要里写着
from / to / 提交 sha / runs / 配额——要跑的就是这一行；之后 `rehearsal` 开头再核对 sha，不一致就失败。

成本上限：真实模型阶段开始前，脚本把内核自己的每工作区每日 token 配额 `LLM_DAILY_TOKEN_BUDGET` 设为
`token_budget`（默认 8000000）并重建 kernel——超额的工作区由 llm-proxy 直接拒绝（平台既有的预算机制，
见 `operations.md` 遗留 19 一节），而不是靠场景自己收敛。默认值按实测定：`runs=10`、不带 `extended` 时，
accept-s2 的工作区一次约用 5.7M token，S3 的约 0.6M（量级与构成见 `host-accept-real-model.md` §8「用量与配额」）；
默认 8M 给 accept-s2 留约三成余量。配额只是上限，`runs=3` 实际用得少得多。带 `extended` 时花费约三倍，
`runs=10` 会超过 10M 的上限，只能少跑几次。配额中途耗尽时，之后的调用都被拒绝，REAL 行量的是配额
而不是模型；验收脚本读 llm-proxy 自己的拒绝日志，有一条就让 `real-budget` 失败并提示调大配额（遗留 586）。`token_budget` 必须是 1 到 10000000 的整数——内核把 0 当成不限额，`plan` 直接拒绝；同一时间只允许一个真实模型
run（`plan` 查本 workflow 未结束的 `+ real model` dispatch，有就失败），避免并发叠加花费。每个验收脚本用自己的一次性工作区，所以单次
回归的上界约为"验收脚本数 × 配额"：`regression` 两个（S2、S3），`journeys` 和 `documents` 各一个，`both` 三个，技能筛查每轮一个。

真实模型的供应商走的是控制台那条路，与管理员在"添加 LLM 供应商"页面上做的完全一样，不写 `config/llm-providers.yaml`，
不放 key 文件，也不跑 `gen-models`：脚本用 bootstrap CLI 建一个一次性平台管理员 `staging-llm-admin`（随机密码，经 stdin），
经 caddy 登录（`/api/auth/login`），调 `issue_llm_admin_token` 拿 5 分钟 token，再对 `/api/llm-admin/providers` 逐个建供应商
（`STAGING_LLM_PROVIDERS_YAML` 只是输入格式，先过 llm-proxy 自己的 schema），用 `PUT …/secret` 设控制台 key，确认 llm-proxy
自己重写了 models.json（`modelsJsonError` 为空），最后对被测模型跑一次控制台的"测试"（一次真实补全加一次工具调用往返，
`STEP real-setup console providers=… test HTTP … completion=… tool_call=…`），两项都 `ok` 才继续。密码、token、key
只经 stdin 或 0700 目录里的 0600 文件，不上命令行。阶段结束时脚本让这个管理员登出（撤销它的 session），密码只存在于脚本
的 shell 里，之后这个账号无人能登录。

每次预演（不论是否带真实模型）在升级之后都经控制台跑一次零 token 的 file probe，覆盖生产主机上的另一条路（`config/llm-providers.yaml` 加
`secrets/llm-provider-keys/<api_key_env>` 的 key 文件，R-24）：写一个假供应商（上游 `.invalid`，不发任何请求）和一个按
`host-env-init.sh` 约定权限的假 key 文件，重建 llm-proxy，要求控制台列表里它是 `source: file` 且读到了 key、`gen-models` 也输出它
（`STEP file-probe providers HTTP … listed-with-key=… gen-models=…`），之后把 yaml 和 key 目录恢复原样；不带真实模型时
临时管理员随即登出。

真实模型阶段开始前，`--real` 的值必须是不含空白和控制字符的 `<provider>/<model id>`（入参检查，秒级失败）；
llm-proxy 写出 models.json 后，脚本确认这个 provider 和模型都在其中（`STEP real-setup models.json providers=… provider_present=… model_present=…`，
不打印名字），否则直接失败——内核的 bootstrap CLI 不校验 `--entry-model`，而 pi 遇到它不认识的 provider 会在启动时退出（与 pi 内置 provider 同名但 models.json 里没有的，则绕过 llm-proxy、因无 key 失败）。
`accept_s2.sh --real` 的冒烟 Turn（`real-smoke`）失败时，它的 `DIAG` 行（入口容器状态与输出末尾，已脱敏）会转印到 job 日志，
`accept_s3.sh --real` 不再运行。真实模型场景里没通过的那几次（`ok=x/N` 里缺的部分）各有一行 `RUN scenario=… run=… outcome=fail …`
转印到 job 日志，只含结果、计数和工具名，不含回复正文；完整日志在上传的 artifact 里。

真实模型阶段跑完打印一行 `STEP real-usage calls=… input_tokens=… output_tokens=… cache_read_tokens=… cache_write_tokens=… cost_usd=…`：取自内核自己的 `llm_usage` 账本，只算真实 provider（不含脚本随后在 fake provider 上跑的部分），不含 provider / 模型名；`cost_usd` 只在 providers yaml 给模型配了 `cost` 时非 0。控制台"测试"直连上游、不经 proxy，不计入这一行，也不受 `token_budget` 约束（两次很小的调用）。下一行 `STEP real-usage-status completed=… error=…` 是这些调用各以什么结果结束：场景只看留下的结果，某一轮因模型调用被上游拒绝而失败时仍可能算 `ok`，所以 `error` 不为 0 就要去 artifact 里看是哪一次（用会核对历史的模型时按设计有两次：`reask` 和 `admin_tickets` 各一次，都是被拒后重问的那次）；它只报数，不影响判定。再下面 `STEP real-usage-cache session=entry|worker_run|admin_agent calls=… input_tokens=… cache_read_tokens=… cache_write_tokens=… cache_read_pct=…` 按会话种类给出未缓存输入、缓存读、缓存写，以及输入 token 里有多少来自前缀缓存（缓存读 ÷ 全部输入，不含没答完的调用），用来看平台有没有改动已经发给模型的历史。紧接着几行 `STEP real-usage-entry turn_call=first|later|unattributed calls=… input_tokens=… cache_read_tokens=… cache_write_tokens=…` 只算入口 agent（`sessions.kind = entry`），按调用在所属 Turn 里的位置拆开：`first` 是每个 Turn 的首次调用（写入上一轮留下的历史、上下文变了时的新快照），`later` 是同一 Turn 的后续调用——实时上下文与历史应从缓存读，`later` 的 `input_tokens` 每次调用只剩新消息与上下文更新的量（遗留 228 / 229）。调用归到它开始时该用户正开着的 `agent_turn`（按调用时刻绑定，不用内核在用量上报时才解析的 `llm_usage.turn_id`，后者可能把上一轮最后几次调用算进下一轮）；没有 Turn 覆盖的调用计入 `unattributed`，看得出拆分覆盖了多少。随后每次入口调用各打一行 `STEP real-usage-entry-call turn=… call=… input_tokens=… cache_read_tokens=… cache_write_tokens=… output_tokens=…`（按调用先后；`turn` 是 Turn 按开始先后的序号，`call` 是它在该 Turn 里的第几次，未归属的两者都是 `-`），后续调用剩下的未缓存输入落在哪次调用上可以直接看出来，不必从合计推断。runner 跑完即销毁，这几行是唯一留下的用量记录。

secret 缺任何一个时，真实模型部分在 job 摘要里标 **SKIPPED** 并打 warning，不会显示为通过；预演本身
照常运行、照常判定。

日志与 artifact 是公开的：workflow 对模型 id、它的两段、yaml 里的 provider 名与上游 URL、
`STAGING_LLM_PROXY_ENV` 里每个 ≥ 8 字符的值（即 API key 本身）做 `::add-mask::`，上传前对日志文件
逐一替换成 `<redacted>`——GitHub 的 secret 打码只作用于 job 日志，不覆盖 artifact。读数规则同 `host-accept-real-model.md`
§5（`REAL scenario=… ok=k/n`），计数记录规则同其 §6——供应商与模型名仍只进 `docs/private/`。

## 5. 仍然只能在生产主机上做的事

| 项 | 为什么预演覆盖不了 |
|---|---|
| 生产数据上的迁移 | 预演的表由基线验收填充，形状接近但不是生产数据；`release.md` 里针对既有数据的 preflight SQL（如 §3.7/§3.8 类检查）仍在主机跑 |
| RagFlow 门与 S4 的 ragflow 部分 | 没有 RagFlow 上游；预演的 S4 只覆盖 docker 门 |
| 局域网 / 路由侧、主机上其他服务 | runner 是孤立的公网 VM |
| 长期运行性质 | 重启恢复、夜间备份计划、日志与磁盘增长——runner 跑完即销毁 |
| 生产上的回滚 | 预演的回滚演练（§2 末行）在一次性主机上走同一条回滚路径，但每个版本 §3 自己列的手动回滚步骤（排空 Worker 等）不在里面；生产回滚仍按 `release.md` §5 与该版本的 §3 一节做 |
| 发版授权 | 预演绿不等于可以上生产；生产 apply 仍需维护者明确同意 |

## 6. 怎么读输出

与 `apply-release.sh` 同格式：每步一行 `STEP …`，停止时 `FAIL <step>`，最后一行
`RESULT ok` / `RESULT failed-at=<step>` / `RESULT acceptance-failures=<n>` /
`RESULT degraded=<step>[,…]` / `RESULT real-model-failures=<n>` / `RESULT rollback-restore-failed`，只有 `RESULT ok` 退出 0。
回滚演练的行以 `STEP rollback-` 开头。`STEP rollback-code NOTE acceptance-failures=…` 只说明 `--from` 的代码回来后验收没过，不等于这一版只回代码不够：
先看 `STEP rollback-code orphans …` 那一行（目标版本新加的服务删掉没有；WARNING 的原因在 `stack.log`）和 `STEP rollback-code docker-gate …` 那一行
（目标版本的旅程场景替管理员采用了新的 docker 门定义，记在数据库里；只回代码之前要把 `--from` 的重新采用，否则它的门会拒绝定义变过的 Operation，
日志里是 409 `operation_definition_mismatch`，不是代码读不了新 schema），再读 `STEP rollback-code | …` 里失败的那一行，
确认是 `--from` 的代码读不了新 schema，才在 `release.md` §6 表里把这一版写成不可逆、回滚要恢复数据库（#1778 曾因孤儿服务的 compose 警告写错，遗留 1098）。
当时 kernel 和 worker-supervisor 的日志在 `rollback-failed-services.log`，恢复数据库之前存下。
`STEP rollback-code NOTE unread goals …` 是另一种：`--from` 的验收过了，但它的内核读不全留下的目标。`HTTP 500` 是计划它整个读不了，`answered without <字段>` 是读得了但丢了那个字段；
两种多半说明 `--from` 早于这一版的回滚底线，500 的原因在 `rollback-unread-kernel.log`（恢复数据库会换掉容器，所以当场存下内核日志）。`ok` 那一行列出的字段里没有这一版新写的那个，说明目标版本的验收没有留下它，`ok` 就没有证明到它。
`ok` 行尾有时多一句「observation compaction refuses to run on this schema」：目标版本给 `observations` 加了外键，`--from` 的观察压缩不认得就拒绝运行，什么都没删，
那一句后面列的就是那些外键。`--from` 的 `RESULT` 因此是 `degraded=observations-compaction`，演练认得这一种，照样让它的内核读目标；别的 `degraded` 仍记 `NOTE`，不读。
`degraded` 是 `apply-release.sh` 的结果原样转出：版本已应用并在运行，但某个不致命的步骤没做完（如
BACKUP_NOW 失败导致 raw-secret-scrub 跳过、scrub 中途失败），该步骤的 `STEP` 行写了要重跑的命令；预演里出现
它同样算失败。`STEP apply | …` 是 `apply-release.sh` 自己日志里的行。完整日志在 artifact `staging-logs`（保留 7 天）：
`baseline-<from>-s{1..4}.log`、`prefetch-probe-<from>.log`、`prefetch-<tag>-<ts>[-pull].log`（tag 目标）、`apply-<tag>-<ts>[-sN].log`、回滚演练的 `apply-<from>-<ts>[-sN].log` / `rollback-restore.log` / `rollback-<from>-s1.log`、`compose-logs.txt` 等。

## 7. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `FAIL preflight … IPv6 disabled` | 主机内核关了 IPv6，而提示里的那个版本早于遗留 1219 的修法，它的 docker-socket-proxy 绑 `[::]:2375`，起不来 | 两头都用带修法的版本，或换一台有 IPv6 的主机；GitHub runner 没有这个问题 |
| `STEP baseline-… RETRY once` | `--from` 版本自己的一项验收第一次没过、重跑一次（只对基线；apply 阶段的验收从不重跑）。已知原因：真实 agent-host 运行时下 kernel 并发处理同一 Turn 的 `message` 与 `turnEnded` 帧，`chat.metadata`（Turn 结束）可能先于助手消息入库推给客户端，`accept_s1` 的 `chat-bob` 读到 1 条历史 | 第一次的日志保留为 `baseline-…-try1.log`；同一项连续两次失败才算基线失败 |
| `FAIL baseline …` | `--from` 版本在这台主机上就过不了验收——环境与生产不等价，预演结论不可信 | 读 `baseline-*.log`；确认是环境差异后可 `--allow-baseline-failures`，并在结论里写明 |
| S1 `chat-alice` 失败、入口容器日志 `fetch failed` | `WORKER_RUNTIME=runsc` 而 runsc 用 gVisor 默认网络栈注册：它访问不到 Docker 内嵌 DNS（`127.0.0.11`，gVisor FAQ 列出的限制），入口容器解析不了 `kernel` / `llm-proxy` | 按生产主机的方式注册：`runsc install -- --network=host`（`daemon.json` 里 `runtimes.runsc.runtimeArgs=["--network=host"]`），workflow 已这样装 |
| S3 `seed-domain-pack` 失败 | `config/ontology/` 里没有 `ops-assets-*.yaml` | 预演脚本已复制；主机上按 `add-domain-pack.md` 放入 |
| S1/S2 egress 探针失败、egress-proxy 日志 `unknown-source` | `config/egress-sources.json` 是 `host-env-init.sh` 建的 root 文件，worker-supervisor（uid 10001）写不进入口容器的来源登记 | 基线前预演脚本按 `host-worker-runtime.md` §4 `chown 10001:10001`（`--from` 版本需要）；若目标版本的 `apply-release.sh` 自己管这一步（`STEP egress-sources`，#491 起），apply 前把文件还原成 root 0644，由产品步骤负责、apply 后的验收来证明 |
