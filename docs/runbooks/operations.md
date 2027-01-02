# Runbook：operations（日常运维——重启顺序、恢复顺序、健康检查、日志与指标）

对应任务：development-tasks.md § S3.10（"`docs/runbooks/`：重启各服务与恢复顺序...健康检查清单、
日志与指标位置"）。设计依据：`docs/graph-ai-middle-platform-design.md` §10.2（docker-compose 骨架）、
§12（可观测与审计）、§13（故障恢复）。

不含：从备份恢复数据库/文件（见 `docs/runbooks/backup-restore.md`）、轮换密钥（见
`docs/runbooks/key-rotation.md`）、排查一次失败的 Task（见 `docs/runbooks/troubleshoot-task.md`）——
本文档只覆盖"服务本身"层面的运维，三份姊妹 runbook 各自覆盖更窄的场景，本文档在相关小节末尾链接过去。

**当前现实与设计文档的差距（先说明，避免误导）**：设计文档 §12 描述的结构化日志固定字段
（`workspace_id/principal_id/.../duration_ms`）、OpenTelemetry trace、待批准数/Conflict 数/token
成本这类业务级 Prometheus 指标**均未实现**——写本文档时 `packages/kernel/src` 下没有任何模块产出
这些指标，`docker compose logs` 看到的是每个服务各自的、未统一格式的 stdout/stderr（`kernel` 服务
用 Fastify 自带的请求日志，`logger: true`；其余服务多数是零散 `console.log`/`console.error`）。
`invariant-checks.ts` 定时校验（development-tasks.md S3.8）**已实现**（`GET /internal/metrics`，
Prometheus 文本格式——见 `docs/runbooks/host-chaos.md` §5），是当前唯一产出真正 Prometheus 格式
指标的模块，规模仅限 I1–I16 违反计数，不覆盖上面这几项业务指标。（遗留 87 之后：agent-host /
worker-supervisor / llm-proxy / egress-proxy / 门也各有一个小的 `/internal/metrics`，各服务日志带同一个
`correlationId`，一次委派可按 Turn id 串起来——读法见 `docs/runbooks/observability.md`。）本文档记录的是**能用的现状**：
`docker compose logs`、`/internal/metrics`、`audit_records` 表、`tasks`/`worker_runs`/
`action_requests` 表——不是 §12 描述的目标形态。

## 1. 目的

- 给出**服务依赖图**（源自 `docker-compose.yml` 的 `depends_on`/`healthcheck`），据此定义"整体冷启动
  顺序"与"单个服务重启不影响其它服务"两种场景该怎么做。
- 给出**健康检查清单**：每个服务怎么确认"起来了且真的可用"。
- 给出**日志与指标位置**：当前唯一可用的观测面是 `docker compose logs <service>` 与内核数据库里的
  `audit_records`/`tasks`/`worker_runs`/`action_requests` 几张表。

## 2. 前置条件

- 目标主机已完成 `docs/runbooks/host-checkout.md`（E3/E4：代码检出、`.env`、密钥占位、Postgres 已建）
  与 `docs/runbooks/host-bootstrap.md`（E2：数据目录树）——即 `${NEXTTIME_DATA}` 与 `.env` 已存在。
- `scripts/gen-handle-keys.sh` 已跑过（`secrets/handle.key`、`secrets/internal.token`、
  `secrets/gate.token` 均已生成，以及它末尾派生的每服务凭证 `secrets/internal-*-to-*.token`——
  具体用途见 `docs/runbooks/key-rotation.md`）。
- 有 `docker`、`docker compose`（v2）。

## 3. 服务依赖图

来自 `docker-compose.yml` 的 `depends_on`（`condition: service_healthy` 的边才会真的等待，其余只
决定创建顺序）：

```
postgres ──(healthy)──> kernel ──(healthy)──> agent-host
                             │                     ↑(healthy)
                             │                docker-socket-proxy
                             ├──(healthy)──> caddy
                             ├──(healthy)──> gate-host
                             └──(healthy)──> collector-host-inventory
                                                   ↑(healthy)
                                          docker-socket-proxy-collector

docker-socket-proxy ──(healthy)──> agent-host
                     ──(healthy)──> worker-supervisor

docker-socket-proxy-images ──(healthy)──> worker-supervisor

docker-socket-proxy-gate ──(healthy)──> gatekeeper-docker

postgres ──(healthy)──> backup
```

**没有 `depends_on` 声明、compose 只按文件顺序创建、彼此无强制等待关系**的服务：
`llm-proxy`、`egress-proxy`、`gatekeeper-ragflow`——这三个不等任何其它服务健康，也没有其它服务等
它们健康（它们的消费者是运行时 HTTP 调用失败重试，不是 compose 级别的启动顺序）。

带 `healthcheck:` 的服务（`docker compose ps` 会显示 `healthy`/`unhealthy`/`starting`）：
`postgres`、`kernel`、`docker-socket-proxy`、`docker-socket-proxy-images`、`docker-socket-proxy-gate`、
`docker-socket-proxy-collector`、`gate-host`（打自己未鉴权的 `/healthz`）。其余服务（`agent-host`、
`worker-supervisor`、`gatekeeper-docker`、`gatekeeper-ragflow`、`collector-host-inventory`、`caddy`、
`llm-proxy`、`egress-proxy`、`backup`）**没有** compose `healthcheck:`——`docker compose ps` 只能看到
`running`/`exited`，"真的可用"要按 §5 的清单逐个探测。

`fake-llm`（`profiles: ["test"]`）与全部 `accept-s2-*`（`profiles: ["accept-s2"]`）、
`worker-runtime`（`profiles: ["build-only"]`）默认 `docker compose up` 不会拉起，不在下面的常驻
服务清单里。`accept_s1.sh`/`accept_s2.sh`/`accept_s3.sh`、`scripts/drill-install.sh`、
`scripts/drill-upgrade.sh` 用的是 `docker compose --profile test up -d`，会把 `fake-llm` 一起拉
起来，验收完不会自己停掉它——验收/演练结束后如果不想让它继续常驻，手动
`docker compose --profile test stop fake-llm`。

## 4. 服务重启顺序

### 4.1 整体冷启动（主机重启后、或首次 `docker compose up -d`）

```bash
cd <CODE_DIR>
set -a; . ./.env; set +a

# 1. 数据层
docker compose up -d postgres
docker compose ps postgres          # 等 healthy

# 2. Docker socket 代理（agent-host / worker-supervisor / gatekeeper-docker / collector-host-inventory 依赖它们健康才起）
docker compose up -d docker-socket-proxy docker-socket-proxy-images docker-socket-proxy-gate docker-socket-proxy-collector
docker compose ps docker-socket-proxy docker-socket-proxy-images docker-socket-proxy-gate docker-socket-proxy-collector   # 等 healthy

# 3. 内核（若数据库是全新的或刚从备份恢复，先跑一次迁移——幂等，可安全重复跑）
# 目标主机通常没有 node/corepack（docs/runbooks/accept-s1.md §1 "主机上有 docker、curl；没有
# node/corepack"）——用容器化的方式跑，同 scripts/accept_s1.sh/accept_s2.sh 自己的 preflight 步骤：
docker compose run --rm --no-deps -T kernel node dist/cli/migrate.js --dry-run   # 先看有没有待跑的迁移
docker compose run --rm --no-deps -T kernel node dist/cli/migrate.js            # 真正应用
# 若这台机器上确实装了 Node/corepack（例如开发机），`make migrate` 是等价的本地路径（Makefile 自己
# 会先跑一次 `pnpm --filter @nexttime/kernel build`）。
docker compose up -d kernel
docker compose ps kernel            # 等 healthy（healthcheck 打 GET /api/health）

# 4. 其余全部服务——compose 自己会按 depends_on 图等 kernel / 各 socket 代理健康后再起
#    对应的消费者；一次性 up 即可，不需要再手动分批：
docker compose up -d
docker compose ps
```

`docker compose up -d`（不带服务名）默认只拉起没有 `profiles:` 标签的服务——`fake-llm`/
`accept-s2-*`/`worker-runtime` 不会被这一条命令拉起，这是设计如此，不是遗漏。

### 4.2 局部重启（改了某个服务的配置/env_file/镜像，其它服务不受影响）

**默认 `docker compose restart <service>` 不会重新读 `env_file`/挂载内容的变化**——它只是重启同一个
容器进程，容器本身的 env/挂载在创建时就已经固化。任何改了 `secrets/*.env`、`config/*.yaml`、或需要
换新镜像的场景，用 `up -d --force-recreate`：

```bash
docker compose up -d --force-recreate <service>
```

已知需要 `--force-recreate` 而不是普通 `restart` 的场景（本仓库其它 runbook 已踩过的坑，这里汇总）：

| 改了什么 | 服务 | 命令 |
|---|---|---|
| `secrets/llm-provider-keys/<NAME>`（换 provider key，R-24） | `llm-proxy` | `docker compose restart llm-proxy`（启动时读文件） |
| `secrets/llm-proxy.env` | `llm-proxy` | `docker compose up -d --force-recreate llm-proxy` |
| `secrets/gatekeeper-ragflow.env` | `gatekeeper-ragflow` | `docker compose up -d --force-recreate gatekeeper-ragflow` |
| `secrets/gatekeeper-ragflow/api_key`（RAGFlow key，R-24） | `gatekeeper-ragflow` | 无需重启（每次调用读文件） |
| `config/llm-providers.yaml`（换 provider，随后必须 `make gen-models` 重生成 `models.json`——见 §6 常见问题） | `worker-supervisor` 消费的是重新生成的 `models.json` 文件本身（bind mount 内容变了，不需要重建容器），但换 provider 后新拉起的入口/Worker 容器才会用上新值 | 见 `docs/runbooks/host-worker-runtime.md` §3（验收脚本 `accept_s1/s2/s3.sh` 不走这条路径——它们经 `deploy/accept/docker-compose.fake.yml` 自行切到 fake provider，不改这份生产文件，见 `docs/runbooks/accept-s1.md` §1） |
| `deploy/caddy/Caddyfile` | `caddy` | 普通 `docker compose restart caddy` 即可（bind mount，不需要重建镜像） |
| `packages/web` 代码改动 | `caddy`（静态产物随镜像走，见 `docs/runbooks/host-caddy.md` §E8.5） | `docker compose build caddy && docker compose up -d caddy` |
| 发版 / 切 tag 后重建 `kernel`（概览的版本号随镜像走，B1） | `kernel` | 先 `export KERNEL_VERSION="$(git describe --tags --abbrev=0) ($(git rev-parse --short HEAD))"`，再 `docker compose build kernel && docker compose up -d kernel`——版本是**构建参数**烙进镜像的 ENV，不是 `.env` 里的值（`.env` 里的 `KERNEL_VERSION` 已不被读取，可删）；漏了 export 概览会显示 `dev`。见 `docs/runbooks/release.md` §3.1 |
| `secrets/handle.key` / `secrets/internal.token`（及其派生的 `internal-*-to-*.token`）/ `secrets/gate.token` | 见 `docs/runbooks/key-rotation.md`（涉及多个服务协同重启，不是单服务局部重启） | — |

### 4.3 恢复顺序（主机崩溃/意外重启后）

Docker 与本仓库每个常驻服务都设了 `restart: unless-stopped`——主机重启、`dockerd` 重启后，
Docker 会自动按它自己记录的容器状态把它们重新拉起，**不需要人工干预**，但顺序不受 `depends_on`
约束（Docker 自身的容器自启动不重新计算 compose 依赖图）。因此主机计划外重启后应该做的是**验证**
而非手工重跑 §4.1：

```bash
cd <CODE_DIR>
docker compose ps                      # 是否所有预期服务都在跑、健康检查是否通过
docker compose ps postgres kernel gate-host docker-socket-proxy docker-socket-proxy-images docker-socket-proxy-gate docker-socket-proxy-collector
```

若 `kernel` 起来时 `postgres` 还没就绪（`unhealthy`/连接失败），Fastify 进程会在健康检查上体现为
`unhealthy`——按 §4.1 的顺序手动 `docker compose up -d kernel` 一次即可（compose 会等
`postgres: service_healthy` 再真正重建/启动它，若 postgres 已经 healthy 则立即返回）。同理，若
`agent-host`/`worker-supervisor`/`gatekeeper-docker` 起来时它们各自依赖的 socket 代理还没
healthy，重新 `docker compose up -d <service>` 一次即可，不需要 `--force-recreate`（配置没变，
只是等待顺序问题）。

若数据库本身损坏（不是"还没起来"，是数据丢失/损坏），走 `docs/runbooks/backup-restore.md` 的恢复
演练，而不是本节的"验证并等待"路径。

### 4.4 全部停止 / 全部启动

```bash
docker compose down          # 不加 -v：保留 pgdata/、workspaces/ 等所有持久卷（都是 host bind mount，
                              # 不受 down 影响；-v 只清 compose 自己管理的匿名卷，本仓库没有这类卷）
docker compose up -d         # 见 §4.1，若数据库不是全新的可跳过迁移步骤
```

## 5. 健康检查清单

| 服务 | 检查方式 | 期望 |
|---|---|---|
| `postgres` | `docker compose ps postgres`（`healthcheck` 用 `pg_isready`） | `healthy` |
| `kernel` | `docker compose ps kernel`（`healthcheck` 打容器内 `GET /api/health`）；从主机：`curl -sk "https://${KERNEL_BIND_ADDR}:8443/api/health"`（经 caddy 反代） | `healthy`；curl 返回 `200` |
| `docker-socket-proxy` / `-images` / `-gate` / `-collector` | `docker compose ps docker-socket-proxy docker-socket-proxy-images docker-socket-proxy-gate docker-socket-proxy-collector`（`healthcheck` 打 `/_ping`） | `healthy` |
| `gate-host` | `docker compose ps gate-host`（`healthcheck` 打容器内 `GET /healthz`，未鉴权；不经 caddy 对外） | `healthy` |
| `agent-host` | 无 compose healthcheck；`docker compose logs --tail 50 agent-host` 里应能看到它已经连上 kernel 的 `/internal/agent-host` WS（不应有持续的连接失败/重连日志） | 无异常重连日志 |
| `worker-supervisor` | 无 compose healthcheck；容器只在 `control` 网络，主机 curl 不到——用 `docker compose exec -T worker-supervisor node -e "fetch('http://localhost:8081/healthz').then(r=>r.text()).then(console.log)"` | `{"status":"ok"}` |
| `gatekeeper-docker` / `gatekeeper-ragflow` | 无 compose healthcheck；用 `kernel` 容器内 `fetch` 打 `/gate/health`（需要 `gate_token`，见 `docs/runbooks/host-gatekeepers.md` §3 的完整命令） | `{"ok":true,"result":{"status":"ok"}}` |
| `caddy` | `curl -sk -o /dev/null -w '%{http_code}\n' "https://${KERNEL_BIND_ADDR}:8443/"` | `200` |
| `llm-proxy` | 无 compose healthcheck；有 `/healthz`（`proxy.ts`），未发布到主机——从同网络的另一个容器打：`docker compose exec -T kernel node -e "fetch('http://llm-proxy:8082/healthz').then(r=>r.text()).then(console.log)"` | `{"status":"ok"}` |
| `egress-proxy` | 无 compose healthcheck；有 `/healthz`（`admin.ts`），但只绑定 `127.0.0.1`（design §7.9 任务原文），从容器自己内部打：`docker compose exec -T egress-proxy node -e "fetch('http://127.0.0.1:3129/healthz').then(r=>r.text()).then(console.log)"`；功能性验证（代理真的放行/拒绝）见 `docs/runbooks/host-worker-runtime.md` §6 | `{"status":"ok"}`（`ADMIN_PORT` 默认 `3129`，`.env`/compose 有覆盖时以实际值为准） |
| `attachment-parser` | 无 compose healthcheck，也**不要 `docker exec` 进去**（§17）：内核每 30 秒探测它的 `/healthz`，看控制台「运行状态」的「服务健康」里 `attachment-parser` 一项；从主机 `docker compose ps attachment-parser`，再隔几分钟读两次 `docker inspect -f '{{.RestartCount}}' $(docker compose ps -q attachment-parser)` | `ok`；`running`；两次读数相同 |
| `backup` | `cat "${NEXTTIME_DATA}/backups/last-success"` | 有内容且时间戳是最近一次 `BACKUP_TIME` 之后 |

一次性看全部服务的粗粒度状态：

```bash
docker compose ps --format 'table {{.Name}}\t{{.Status}}\t{{.Health}}'
```

## 6. 日志位置

- **每个服务的 stdout/stderr**（当前唯一的日志来源）：
  ```bash
  docker compose logs -f <service>          # 实时跟随
  docker compose logs --since 1h <service>  # 最近一小时
  docker compose logs --tail 200 <service>
  ```
  没有集中式日志收集（无 ELK/Loki 之类的 sidecar）——每个服务的日志只存在于该容器自己的日志驱动
  （Docker 默认 `json-file`）里，容器被 `docker rm` 后日志随之消失，除非在那之前已经 `docs compose
  logs` 导出。
- **日志有上限（遗留 1071）**：`docker-compose.yml` 的 `x-logging` 锚点给每个服务定了 `json-file`、每份最多
  `LOG_MAX_SIZE`（默认 `50m`）、最多 `LOG_MAX_FILE`（默认 3）份，worker-supervisor 拉起的入口、管理与 Worker
  容器用同一组值（它的 `CONTAINER_LOG_MAX_SIZE` / `_FILE`）。超出的旧日志被 Docker 轮转删掉，所以
  `docker compose logs` 只看得到最近这一段；要留得更久就先导出。改这两个值、或从没有上限的版本升上来，
  只对重建后的容器生效：`docker compose up -d` 会重建配置变了的服务，常驻的入口与管理容器要等它们下次被
  worker-supervisor 重建（或手动停掉，下次用到时重建）。主机 Docker 自己的默认配置不动。
- **`update-feed`**（S10 U1，见 §16）：`docker compose logs --tail 20 update-feed`——每次成功写
  `downloaded channel.json (<n> bytes)`，失败写原因并保留上一份文件。它停了或 GitHub 不通，控制台运行状态页「版本信息」
  在 48 小时后变成"陈旧"；记录格式不对则是"异常"。它只影响升级提醒，不影响任何其它功能。
- **`audit_records` 表**（内核里唯一的持久化、可查询的操作记录，design §12"append-only"）：每次
  `dispatchCapability` 的成功调用、每次 Task/WorkerRun/ActionRequest 的领域状态转移都在这里落一行
  （`workspace_id`/`actor_principal_id`/`action`/`resource_type`/`resource_id`/`payload`/
  `created_at`）。经 `audit_query`/`reconstruct` capability（human 通道，`minRole: auditor`）读，
  或直接 `psql`：
  ```bash
  docker compose exec -T postgres psql -U nexttime -d nexttime -c \
    "select created_at, actor_principal_id, action, resource_type, resource_id \
     from audit_records where workspace_id = '<workspace-uuid>' order by created_at desc limit 50;"
  ```
  Web 控制台的"审计"页（`#/govern/audit`，见 `docs/runbooks/web-console.md`）是这张表的 UI。
- **`tasks` / `worker_runs` / `action_requests` 表**：一次 Task/审批的完整状态与失败原因——用于
  排查一次失败的 Task 时，见 `docs/runbooks/troubleshoot-task.md`（不在本文档重复）。
- **`explain` capability**：某个 Fact/Decision/Turn 的溯源链（Observation → Activity → Source +
  Principal），同样在 `docs/runbooks/troubleshoot-task.md` 展开。

## 7. 指标位置

**现状：没有业务指标端点（只有小的 `/internal/metrics`）。** 设计文档 §12 列出的业务指标（待审批数与等待时长、
ActionRequest 终态计数、open Conflict 数、Fact 按状态分布、每 Task/每 Turn 的 token 成本、入口 agent
重启次数、Worker 失败率）目前**没有**任何服务以 Prometheus 指标暴露（内核的 `GET /internal/metrics`
只有 I1–I16 违反计数，各运行时服务的 `/internal/metrics` 是各自的小计数，见 `observability.md`），也没有 OpenTelemetry
exporter/collector 接入（`packages/kernel/src` 下没有 `prom-client`/`opentelemetry` 依赖）。能拿到
的近似替代：

| 想看的东西 | 现在怎么拿 |
|---|---|
| 待审批数 | `list_pending`（human 通道，`minRole: operator`）——web 控制台侧栏徽标就是这个；或 `select count(*) from action_requests where status = 'pending_approval' and workspace_id = '<ws>';` |
| ActionRequest 终态分布 | `select status, count(*) from action_requests where workspace_id = '<ws>' group by status;`（`get_operation_stats{gatekeeperId?, days?}` 是一个更窄的、只覆盖 execute 类 Operation 的聚合读能力，见 `docs/runbooks/web-console.md` 已知缺口第 12 条） |
| open Conflict 数 | `select count(*) from conflicts where status = 'open' and workspace_id = '<ws>';`（也可用 `list_conflicts` capability，`status:'open'`；handler 自 S3.2 起已挂，S3.7 "无 handler"清单已过时；这里直接查表只是不依赖内核在线） |
| 每 Task 的 token 成本 | `select id, tokens_used, tokens_counted, token_budget from tasks where workspace_id = '<ws>' order by created_at desc;`（`tokens_used` 是全额，`tokens_counted` 是计入预算的量，cache read 按十分之一，遗留 967 阶段 2）；更细的 `llm_usage` 表按 provider/model 记录每次调用的 token、`counted_tokens` 与估算成本 |
| 记忆学习花了多少 | `select (started_at at time zone 'utc')::date as day, count(*) filter (where status <> 'refused') as calls, sum(cost_usd) as cost_usd from llm_usage where workspace_id = '<ws>' and purpose = 'memory' group by 1 order by 1 desc;`（llm-usage/0006，E4-1b）。入口 agent 在后台整理长期记忆时的模型调用，不归任何 Turn（`turn_id` 为空），照常计入每日 token 与成本上限；控制台「用量趋势」有这种调用时单列「其中记忆学习」。记忆没打开时正常没有这种行；有的话，是入口容器自己在请求里带了这个标签（它只影响记在哪一栏，不影响额度与上限） |
| 带交接的上报判没判到线 | `select task_id, reported_at, judged_at, near_line, reason, token_budget, tokens_counted, recent_counted from task_handoff_judgments where workspace_id = '<ws>' order by reported_at desc;`（遗留 967 阶段 3 W3-1）。只有带未完成事项、不是子 Task、没有 `purpose` 的上报才有一行；上报后约 10 秒判一次，判过不再改。`judged_at` 为空超过一分钟说明出站事件没被消费，看 kernel 日志里有没有 `outbox delivery failed: TaskHandoffReported`。重试用完、不会再投的（死信）：`select id, created_at, attempts, payload->>'taskId' as task_id from outbox where workspace_id = '<ws>' and event_type = 'TaskHandoffReported' and dispatched_at is null and attempts >= 10;`（10 是 `OUTBOX_MAX_ATTEMPTS`），有行就说明这些 Task 的判定一直失败、不会再判，按日志里同一事件的错误查原因。这一版只记录，不续作 |
| 续作链为什么没再续 | `select resource_id as task_id, created_at, payload->>'reason' as reason, payload->>'detail' as detail, payload->'progress' as progress from audit_records where workspace_id = '<ws>' and action = 'task.not_continued' order by created_at desc;`（遗留 967 阶段 3）。`reason` 取值：`continuations`、`same_unfinished`、`no_progress`、`authority`、`quota`、`concurrency`；`authority` 时 `detail` 说是哪一种（`disabled`、`role`、`definition_not_enabled`、`caller_revoked`、`api_key_revoked`、`no_previous_scope`）；`progress` 是门调用数、其中新的、观察事实数、其中新的。`same_unfinished` 和 `no_progress` 会给请求人和所有者发 `task_no_progress` 通知（W3-3c），没收到就查出站事件：`select id, attempts, dispatched_at from outbox where workspace_id = '<ws>' and event_type = 'TaskNotContinued' order by id desc;`，看 kernel 日志里有没有 `outbox delivery failed: TaskNotContinued`。重试用完、不会再投的（死信）：`select id, created_at, attempts, payload->>'taskId' as task_id from outbox where workspace_id = '<ws>' and event_type = 'TaskNotContinued' and dispatched_at is null and attempts >= 10;`（10 是 `OUTBOX_MAX_ATTEMPTS`）。 |
| 入口 agent 重启次数 | `docker compose exec -T worker-supervisor node -e "fetch('http://localhost:8081/resident/<principalId>', {headers:{authorization:'Bearer '+require('fs').readFileSync('/run/secrets/internal_token','utf8').trim()}}).then(r=>r.json()).then(b=>console.log(b.restarts))"`（见 `docs/runbooks/host-worker-runtime.md` §9） |
| Worker 失败率 | `select failure_reason, count(*) from tasks where workspace_id = '<ws>' and status = 'failed' group by failure_reason;`（`failure_reason` 取值见 `docs/runbooks/troubleshoot-task.md`） |

`invariant-checks.ts`（development-tasks.md S3.8，I1–I16 定时校验 → 指标与日志）已实现——
`packages/kernel/src/substrate/audit/invariant-checks.ts`，随内核进程按 `INVARIANT_CHECK_INTERVAL_MS`
（默认 10 分钟）定时跑，违反的不变量打结构化 `warn` 日志、`GET /internal/metrics` 暴露当前计数；
混沌演练脚本（主动杀容器验证 §13 自愈）与这个监控器的运维面见 `docs/runbooks/host-chaos.md`。

**采集器 / 外部运行时的失联（S6，遗留 41 后半）**：`nexttime_invariant_violations{invariant="ops.collector_silent"}`
——`active` 且 `standard` 工作区里、由 `service` Principal 拥有、曾经提交过观察、但最近一次观察距今超过
2 小时（`collectorSilenceThresholdMs` 缺省；约 8 个采集周期）的 Source 数。内核听不到被它拒掉的采集器
（401 不落任何行），所以能看见的信号是随之而来的**沉默**：token 指向了错的工作区、Handle 被撤销、采集器
容器停了，都表现为这一项 > 0。`sample` 里给出 `<workspaceId>:<sourceId> (<name>, last observed <时间>)`。
ephemeral 与 disabled 工作区的 Source 不计（本就该安静）。采集器自己那一侧：interval 模式每轮失败的日志行
带 `consecutiveFailures`，内核拒绝时还带 `kernelStatus` / `kernelErrorCode`；连续
`HOST_INVENTORY_FAILURE_STREAK_ALERT`（缺省 3）轮后变成 `level: "error", message: "collector failing
repeatedly"`——`docker compose logs collector-host-inventory | grep 'failing repeatedly'` 即可。

**对话一直「排队中」（遗留 1180）**：一个人的入口智能体（管理员智能体同理）一次只答一条消息，他在别的对话里发的排队，
前一轮答完自动开始，每 15 秒还有一次巡查兜底。`nexttime_invariant_violations{invariant="ops.turn_queue_stuck"}` 大于 0，
表示有人的智能体有在等的、没有在跑的，而且超过 5 分钟没有任何一轮开始。先看 agent-host：没连上时一轮也不开始，连上后自己接着走；
它健康就看 kernel 日志里含 `turn queue` 的行。正常排队时在跑的那一轮不会让它报警。谁在等、等了多久：

```sql
select workspace_id, started_by, coalesce(metadata ->> 'sessionKind', 'entry') as agent, chat_id, id, status,
  created_at as sent_at, started_at
from activities where kind = 'agent_turn' and status in ('running', 'queued')
order by workspace_id, started_by, created_at;
```

不用手工改这张表：不想等的由本人在对话里点「取消排队」；等满一小时的自动记为没有回答，原因写在对话里。

## 8. 验证

```bash
docker compose ps --format 'table {{.Name}}\t{{.Status}}\t{{.Health}}'
curl -sk -o /dev/null -w '%{http_code}\n' "https://${KERNEL_BIND_ADDR}:8443/api/health"
```
期望：全部预期服务 `running`（有 healthcheck 的额外要求 `healthy`）；curl 返回 `200`。

## 9. 回滚

- 单服务局部改动：见 §4.2 表格——多数场景是"改回旧的 `secrets/*.env`/`config/*.yaml` 再
  `--force-recreate`"；`caddy`/`kernel` 等有镜像版本概念的服务可以 `docker image ls
  nexttime-ai-<service>` 找回上一个镜像 id，`docker compose build` 前先 `git checkout <上一个
  commit>`。
- 整体回滚：`git checkout <上一个已知良好的 commit/tag>` → 按 §4.1 重新走一遍冷启动顺序（`make
  migrate` 对回滚同样安全——迁移只增不减，回滚代码不会自动回滚 schema；若确实需要回滚一次迁移，
  这是数据层面的操作，超出本文档范围，评估前先做一次 `docs/runbooks/backup-restore.md` 的完整
  备份）。
- 不确定改动是否安全时，优先用 §4.2 的 `--force-recreate` 而不是 `docker compose down`
  再 `up`——前者只重建目标服务，后者会短暂中断所有服务（即使随后立刻 `up -d` 拉回来）。

## 10. 工作区清除（purge，S6）

工作区的生命周期是 `active → disabled → purged`（`docs/console-completion-plan.md` §4）；`purged`
是终态：行与级联数据删除，平台审计行 `platform.workspace_purged`（谁、何时、清了什么——按表计数、
撤销的 Handle 数、随之删除的用户、service Handle 警告）保留。控制台"工作区"页的清除入口与下面的脚本
是**同一条路径**（`application/platform/purge-workspace.ts`）。

**前置条件（内核强制，脚本与页面一致）**：`disabled` 满 7 天（`workspaces.disabled_at`，迁移 core
0030；0030 之前就已 `disabled` 的行 `disabled_at` 为空、视为立即可清），或 `ephemeral` 且 `expires_at`
已过（此时哪怕仍 `active` 也可清——S5.3 `--expired` 的语义不变）；平台默认工作区永远拒绝。

**级联（一个事务）**：撤销并删除全部 CapabilityHandle → Task → Chat / Turn / Activity / Decision /
Conflict / Fact / Object / Source / Observation / Evidence → 该工作区自己的审计行 → Principal →
工作区行；再加上"成员资格全在该工作区、且从未激活（无密码、无控制台登录、无平台审计 / 设置版本引用、
不是管理员）"的 User——这是验收残留用户（A6）的真正修法；有任何引用的 User 内核留下不删（审计只增不减），
用户页的 `hideResidual` 缺省过滤把它们藏起来。主机侧的入口容器与 `${NEXTTIME_DATA}/workspaces/<principalId>`、
`workspaces/tasks/<taskId>` 目录内核不碰，脚本按内核打印的 `PRINCIPAL=` / `TASK=` 行清理。

**两条从主机实战学来的边**：(a) 工作区里若还有 `service` Principal（采集器、外部运行时），预览与结果都带
`service_handle_in_use` 警告——它的 Handle 还在被某个进程用，清除后那个进程立刻 401（遗留 41 的来源），
先把那个进程指回正确的工作区；(b) 上面的 User 级联。

```bash
# 列出现在就能清的（到期 ephemeral；加 --include-disabled 含禁用满 7 天的）——不删任何东西
sh scripts/delete-workspaces-matching.sh --expired
sh scripts/delete-workspaces-matching.sh --expired --include-disabled

# 真删：每个工作区走 scripts/delete-workspace.sh（内核 purge-workspace + 主机侧目录 / 容器清理）
sh scripts/delete-workspaces-matching.sh --expired --yes
sh scripts/delete-workspaces-matching.sh --expired --include-disabled --yes

# 单个：预览（dry run）→ 执行
docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js purge-workspace <workspaceId>
sh scripts/delete-workspace.sh <workspaceId> --name <expected name>

# 名字正则仍可用，但不满足前置条件的会被内核拒绝（计入失败、继续下一个）
sh scripts/delete-workspaces-matching.sh '^accept-s3' --yes
```

- `--actor <login>`：审计行记录的管理员。不传时取 `.env` 里 `NEXTTIME_PLATFORM_ADMINS` 的第一个；
  两者都解析不到用户时审计行**照写**，记为未署名的主机操作（`actor_user_id` 为空、
  `payload.attributedActor: false`，迁移 core 0032），内核另在 stderr 打一行 `workspace_purged` 事件并明说。
  `create-workspace` / `add-principal` / `issue-service-handle` / `create-platform-admin` / `set-password`
  同样接受 `--actor`，各写一条 `cli.*` 平台审计行，规则相同（2026-10-02 复审 R-28 / L1-14，迁移 core 0036）。
- `--force`（仅 `delete-workspace.sh` / 正则模式）：操作员越权，走旧的 `delete-workspace` 子命令跳过
  前置条件——只用于"建错了、不想等 7 天"的情形；审计行 `forced: true`。
- 从未激活且已无活跃成员资格的残留用户（例如已 `remove_membership` 的），控制台用户页的"清理待激活用户"
  批量入口（`purge_user`）处理；每个 id 各自给出 `purged` / `skipped` 与原因。
- 备份里的旧 dump 不受影响（`docs/runbooks/backup-restore.md`）。
- **一个已停但还没到期的验收工作区，它的入口容器不必等 7 天**（收尾波次 C9："验收残留自动清理"）：
  `accept_s1.sh`/`accept_s2.sh`/`accept_s3.sh` 自 STATUS 收尾波次起在自己的 `cleanup_step`（挂在
  统一的 `on_exit` EXIT trap 上，跑失败也会触发）里经 `POST /resident/reclaim` 立即回收
  （不是停）自己的入口容器；早于这次改动的历史残留用
  `sh scripts/sweep-accept-entry-containers.sh [--yes]`（默认 dry run，按 `nexttime.workspace`
  标签 + 工作区名 `^accept-s[1-4]-` 识别，只删容器不动数据库行）——见
  `docs/runbooks/accept-s1.md` §7。

### 10.1 观察记录压缩（遗留 103）

`observations` 是库里唯一会随采集一直增长的表：采集器每轮在每个阶段各写一条（遗留 103 之前是每个条目一条），
没有别的删除路径，工作区清除只删整个工作区的。保留规则（维护者 2026-10-04 决定）：年龄闸 30 天，带 payload
的观察（门观察、任务结果）永不压缩。一行只有同时满足下面五条才删——没有任何 Fact 的 `observation_id` /
`last_observation_id` 指向它（不论 Fact 状态）；不是它所属 Source 最新的一行；不是它所在
`(workspace, activity, source)` 剩下的最后一行；`content = '{}'`；早于 30 天——所以 Fact 的起源、
私有 Source 带来的 Fact 可见性、Source 新鲜度 / 静默检测、观察窗口、`explain` 与 PROV 导出读到的都不变
（机制与依据：`packages/kernel/src/application/platform/compact-observations.ts`）。

每次发版应用都会在 `BACKUP_NOW` 成功之后自动跑一次（`release.md` §3"观察记录压缩"）。要手动跑：

```bash
# 演练（缺省）：按类别打印各工作区的计数——payload / referenced / source-newest /
# last-of-activity-source / would-delete——什么都不删、不写审计
docker compose run --rm --no-deps -T kernel node dist/cli/compact-observations.js
# 真删：先确认有一份新的 dump（docker compose run --rm -e BACKUP_NOW=1 backup），再
docker compose run --rm --no-deps -T kernel node dist/cli/compact-observations.js --yes [--actor <login>]
# 可选：--older-than-days <n>（缺省 30）、--workspace <id>、--batch-size <n>（缺省 10000）
```

按每个 Source、每 1 万行一个短事务分批删（用 core 0039 的索引，不长时间持锁，采集与 Fact 写入照常）；
两个同时跑的 `--yes` 由一把事务级 advisory lock 逐批串行。每次 `--yes` 写一条平台审计
`cli.observations_compacted`（参数、各工作区按类别的计数；中途失败也写，`completed: false` 加错误信息）；
`--actor` 规则同 §10，解析不到时记为未署名的主机运维动作（迁移 core 0040）。第二次紧接着跑应当删 0 行。
被删的行要找回，只能从压缩前那份 dump 恢复到临时库里查（`backup-restore.md`）。

## 11. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `kernel` 起来后 `docker compose ps` 一直显示 `starting`，很久都不变 `healthy` | healthcheck 的 `start_period` 是 10s、`retries: 5`、`interval: 10s`——最长到 60s 才会判定 `unhealthy`；正常冷启动（尤其是 postgres 刚建库、还没跑迁移）可能确实需要这么久 | 等到 60s 再判断；若之后仍不健康，`docker compose logs kernel` 看是否是数据库连接失败或迁移未跑 |
| 改了 `secrets/*.env` 之后重启了服务，行为看起来还是旧值 | 用了 `docker compose restart` 而不是 `--force-recreate`（§4.2） | `docker compose up -d --force-recreate <service>` |
| `docker compose logs <service>` 什么都看不到，或只有很少几行 | 容器刚被 `--force-recreate` 过（旧容器的日志随旧容器一起没了），或该服务本身就没有多少输出（如 `egress-proxy`/`llm-proxy` 空闲时几乎不打印） | 正常；需要持续观测时用 `docker compose logs -f`，从这次重建之后开始跟随 |
| `caddy` 起来了，但 `/api/*` 反代一直 502 | `caddy` 的 `depends_on: kernel` 只保证启动顺序，不等待 kernel 的健康检查（compose 定义如此——`kernel` 有 `condition: service_healthy` 边，`caddy` 自己那条也是，见 `docker-compose.yml`，实际仍可能出现短暂窗口） | 重试几次；若持续 502，按 §5 单独验证 `kernel` 是否真的 `healthy` |
| 想看待审批数 / Conflict 数 / token 成本这类业务指标的面板，发现没有 | 见 §7——`/internal/metrics` 只覆盖不变量违反计数与各运行时服务自己的小计数，设计文档 §12 的业务指标体系尚未实现，这是代码现状 | 用 §7 表格里的 SQL/capability 近似替代；不变量与各服务计数读 `/internal/metrics`（`host-chaos.md` §5、`observability.md`）；若确实需要业务指标端点，那是一项新的实现任务 |
| 目标主机上跑 `make migrate` 报 `corepack`/`pnpm` 不存在 | 目标主机通常没有 Node/corepack（`docs/runbooks/accept-s1.md` §1） | 用容器化命令 `docker compose run --rm --no-deps -T kernel node dist/cli/migrate.js`（见 §4.1）；`make migrate` 只在装了 Node/corepack 的机器（如开发机、CI）上直接可用 |
| `docker compose run --rm --no-deps -T kernel node dist/cli/migrate.js` 报找不到该文件 | `kernel` 镜像还没构建，或构建的是旧代码 | `docker compose build kernel` 后重试 |
| `kernel` 日志里有 `adapters/db/pool: checked-out client error`，错误码 `25P03`（`terminating connection due to idle-in-transaction timeout`） | 内核的一个事务开着、5 分钟没有发出语句，Postgres 结束了这个会话并放掉它持有的锁（遗留 1069）。这次请求或后台循环失败、事务回滚，内核照常运行 | 内核在事务里等别的服务最长 30 秒（worker-supervisor 的调用），等满 5 分钟说明卡住了：按日志时间找前后是哪个请求或循环，记下来报问题。同一条日志带 `57P01` 是 Postgres 重启了或连接被结束 |
| 请求或后台循环报 `timeout exceeded when trying to connect` | 内核等一条数据库连接等满 30 秒（遗留 1069）：连接都被占着没还，或数据库连不上 | `docker compose ps postgres`、`docker compose logs --tail 50 postgres` 看数据库；数据库正常时看内核的会话在做什么：`docker compose exec -T postgres psql -U nexttime -d nexttime -c "select pid, state, now() - xact_start as xact_age, wait_event_type, left(query, 80) as query from pg_stat_activity where datname = 'nexttime' order by xact_start nulls last;"` |

## 12. 供应商管理（S6-B / S7-A）

`docs/console-completion-plan.md` §5.4 / §6；`docs/platform-admin-design.md` §6.2；`docs/STATUS.md`
维护者决定（2026-09-22）① 控制台写供应商密钥不走审批 / ⑤ 不改 `${NEXTTIME_DATA}/config/` 属主。平台页
「模型与供应商」（`#/platform/models`，仅管理员）管理 llm-proxy 里的供应商：名称、API 种类
（`openai-completions` / `openai-responses` / `anthropic-messages`——Gemini 走其 OpenAI 兼容端点，§12
第 2 项）、Base URL、鉴权头、密钥环境变量名（可选，见下）、模型清单与显示名、启用；「测试调用」= 一次
补全 **+ 一次强制工具调用往返**；密钥可在详情抽屉里直接设置/更换/清除。

**路径**：浏览器 → caddy `/api/llm-admin/*`（`deploy/caddy/Caddyfile`，去掉前缀后改写为 llm-proxy 的
`/admin/*`，边缘先要求 `X-Requested-With: nexttime`）→ llm-proxy 管理端点（`packages/llm-proxy/src/admin-api.ts`）。
鉴权是内核 `issue_llm_admin_token` 签发的 5 分钟平台 JWT（Handle 密钥签名，`typ` / `aud` 不同——Handle 永远进不了
管理端点，管理令牌也永远不是 Handle）。内核只签令牌、只记审计，**不存供应商记录、不见密钥**。

**llm-proxy 的状态**：

| 主机路径 | 容器内 | 内容 | 谁写 |
|---|---|---|---|
| `${NEXTTIME_DATA}/llm-proxy/providers.json` | `/data/state/providers.json`（rw） | 控制台写入的供应商（`provider-store.ts`，原子写：`.tmp` + rename） | llm-proxy（uid 10001） |
| `${NEXTTIME_DATA}/llm-proxy/keys.json` | `/data/state/keys.json`（rw，mode 0600） | 控制台写入的供应商密钥（`key-store.ts`，S7-A，按 provider id）——**从不出现在响应 / 日志 / 审计里** | llm-proxy（uid 10001） |
| `${NEXTTIME_DATA}/llm-proxy/tested-keys.json` | `/data/state/tested-keys.json`（rw，mode 0600） | 每个供应商最近一次测试用的是哪把密钥：那把密钥的 scrypt 摘要（每条一个随机盐）与那次测试的时间，不含密钥本身；随备份进档（见 `backup-restore.md`「归档现在含真实密钥」）（`tested-keys.ts`，遗留 202 / 203）。密钥换了（重启轮换 env / 密钥文件，或测试进行中改了控制台密钥），旧测试结果就不再显示，供应商显示「未测试」。文件缺失或损坏只记一条 warn，测试结果照旧显示，下次测试时重写 | llm-proxy（uid 10001） |
| `${NEXTTIME_DATA}/llm-proxy/model-limits.json` | `/data/state/model-limits.json`（rw） | 每个供应商的模型上下文长度、单次最多输出、自动压缩线（`model-limits.ts`，遗留 1193）：管理员填写的和供应商返回的分开记，按上游地址记，地址变了就作废；不含密钥，随备份进档。文件缺失或损坏按空处理（全部回到默认值），记一行日志，不影响启动 | llm-proxy（uid 10001） |
| `${NEXTTIME_DATA}/config/llm-providers.yaml` | `/data/config/llm-providers.yaml`（**ro**） | 操作员的基础配置，不变 | 操作员 |
| `${NEXTTIME_DATA}/models/models.json` | `/data/models/models.json`（`models/` 目录 rw） | 合并目录（yaml + store，仅启用的），每次变更后原子重写 | llm-proxy 与 `make gen-models` |

`models.json` 自 S7-A 起单独一个目录（不再挂在 `config/` 下）——维护者决定 ⑤ 不给 `${NEXTTIME_DATA}/config/`
换属主，所以 llm-proxy 原子重写的目标挪到它自己能拿到写权限的 `${NEXTTIME_DATA}/models/`（`host-env-init.sh`
创建，0755，归 10001）；这也顺带避免了内核 / worker-supervisor 因为要读 `models.json` 而被迫挂进
`llm-proxy/`（那个目录现在还多了 `keys.json`）。

合并规则按名字：store 条目**整体**覆盖同名 yaml 条目（页面来源列显示「覆盖 yaml override」）；yaml 条目永远
视为启用，「停用」一个 yaml 供应商就是写一条 `enabled:false` 的覆盖；删除覆盖 = 恢复 yaml 条目；纯 yaml
条目不能在页面删除（409 `provider_from_file`，改 yaml）。`admin` / `healthz` / `internal` 是保留名。

**上下文长度与自动压缩（遗留 1193）**。每个模型有两个数，对话到多长压缩由它们和压缩线决定：

| 量 | 取值顺序 | 默认值 |
|---|---|---|
| 上下文长度（含输出） | 管理员填写 → 供应商返回 → 默认 | 128,000 |
| 单次最多输出 | 管理员填写 → 供应商返回（最多用到 32,768）→ 默认 | 16,384 |
| 自动压缩线（按供应商设，表单「高级」里） | 管理员填写 → 默认 | 600,000 |

实际压缩的位置 = 压缩线与「上下文长度 − 16,384」里较小的一个（上下文不到 65,536 的，预留按四分之一）。

- **什么时候读**：「测试调用」、表单里获取模型列表、保存供应商或密钥之后还有模型没读到过时。每次是一个
  `GET <Base URL>/v1/models`，用这个供应商自己的密钥发给它自己的上游，记一条平台审计
  `platform.llm_provider_models_listed`；读不到或失败都不影响保存和测试，保存最多为它等 5 秒，晚到的结果照样记下。
- **看在哪里**：列表的状态列显示「N 个上下文未知」；详情抽屉每个模型一行，写明数值、来源和到多少自动压缩。
- **什么时候生效**：保存或读到新值后 llm-proxy 重写 `models.json`，之后启动的容器用新值，已经在跑的入口容器等下一次重建。
  容器日志 `nexttime-selfcheck check=compaction_lines result=ok models=<N>` 是带压缩线的模型数；每压缩一次记一行
  `nexttime-<模式> check=compaction result=ok|fail|aborted reason=<原因> tokens_before=<压缩前长度>`。
- **从没有这项的版本升级上来**：不做任何事就和以前一样（都按 128,000）。在控制台对每个供应商点一次「测试调用」就读回来；
  读不到的，在「编辑」里每个模型下方填写。上下文不到 64,000 的模型不适合作入口智能体，表单和详情会说明。
- **长对话换到上下文更短的模型**：旧内容一次放不下时先截短再总结：长消息去掉中间，还不够就略去较早的消息，摘要里会说明有内容略去。
  之后模型只看得到摘要，换回原来的模型也一样；原文在对话记录里，要紧的细节请在对话里再说一次。日志：
  `nexttime-<模式> check=compaction_fit result=cut tokens=<原来多长> room=<放得下多长> messages=<几条> left_out=<略去几条>`。
- **填写的上下文长度比模型真实的大**：供应商返回了长度而填写的更大时，表单当场提醒；供应商没返回时只能靠模型拒绝才知道。对话超长后
  这一轮可能报「模型拒绝了这次调用」，再发一条会截得更短重试，差得不多一两次就恢复；看到这种情况把「上下文长度」改对。
- **日志 `model-limits.json has numbers out of the range`**：文件里有这个版本不接受的数（`numbers` 列出供应商、模型和字段），按没有填写处理，
  其余照用。在控制台重新填写，或点一次「测试调用」读回来。
- **一轮里反复压缩**：对话里一轮最多自动压缩 20 次，之后这一轮不再压缩。压缩线比模型的上下文低很多时，模型能看到更多内容，还可能答完；
  上下文短的模型用默认压缩线，上面只剩约 16K，这一轮很快会因为太长而失败。再发一条照常压缩、照常回答。日志
  `nexttime-<模式> check=compaction_fit result=no_more most=20` 每轮最多一行；之后每次调用模型前还有一行
  `check=compaction result=aborted reason=threshold`，那是平台停的，不是人停的。看到它，多半是压缩线填得太低、工具一次返回得太多，
  或者模型的上下文太短、放不下这件事：换上下文更长的模型，或把事情拆成几轮。Worker 不受这个上限：它的整个任务就是一轮，由任务的 token 预算管。
- **压缩线不要填得太低**：最小能填 40,000，但摘要本身就可能有一万多，压完还在线上，会几乎每次调用都压缩。没有特别的理由就留空。
- **回滚到没有这项的版本**：旧 llm-proxy 不读 `model-limits.json`，不用删；要重写的是 `models.json`，否则旧运行时镜像会照文件里的
  真实长度走，对话会长到「上下文长度 − 16,384」才压缩。旧版本的栈起来之后，在检出目录里：

  ```bash
  set -a; . ./.env; set +a
  f="$NEXTTIME_DATA/models/models.json"
  docker compose run --rm --no-deps -T llm-proxy node dist/cli/gen-models.js </dev/null >"$f.tmp" && chmod 644 "$f.tmp" && mv "$f.tmp" "$f"
  grep -c compactAtTokens "$f"   # 应为 0
  ```

  核对是 0 之后，再到运行层页点「现在重建」，把常驻智能体换到旧镜像。顺序不能反：容器用的是它启动那一刻的文件。这里不用
  `make gen-models`：它先在本机构建 llm-proxy，会顶掉 `pull-images.sh` 验过签的那个镜像，还要出网。

**一次性主机步骤**（新目录；否则页面每次写入 503 `store_unwritable`，或 models.json 重写失败并在列表里以
`modelsJsonError` 显示）：

```bash
set -a; . ./.env; set +a
sudo -E sh scripts/host-env-init.sh                        # 幂等；补建 models/（0755，归 10001）
sudo -E sh scripts/host-llm-proxy-init.sh                   # mkdir+chown llm-proxy/ 归 10001（providers.json / keys.json）
export KERNEL_VERSION="$(git describe --tags --abbrev=0) ($(git rev-parse --short HEAD))"   # release.md §3.1
docker compose build kernel llm-proxy caddy                # kernel：新能力 + 两条内部路由 + 新挂载；caddy：新路由 + 新页面
docker compose up -d kernel                                # 无新迁移；等 healthy（§4.1）
docker compose up -d --force-recreate llm-proxy            # 新挂载 + 新环境变量（restart 不重读，§4.2）
docker compose up -d caddy                                 # 新镜像（Caddyfile 是 bind mount，但页面在镜像里）
```

不重建 kernel 的后果：页面 `issue_llm_admin_token` 返回 `not_found`，llm-proxy 的预算轮询与审计回写一直 404；
`list_models`/`list_platform_models` 仍读旧的 `/data/config` 挂载，找不到 `models.json`。

`${NEXTTIME_DATA}/config/` **不再**因为供应商管理而改属主（S7-A 维护者决定 ⑤，取代了 S6-B 原来"把 config/
属主改成 10001"的方案；`host-llm-proxy-init.sh` 现在只 chown `llm-proxy/`）。容器内 `llm-providers.yaml`、
`handle.pub`、`egress-sources.json`、`ontology/` 仍以 `:ro` 单独挂载（不再是"整体 rw 目录 + ro 覆盖"的嵌套
挂载技巧）——llm-proxy 的写面现在是 `llm-proxy/`（providers.json、keys.json）与 `models/`（models.json）两个
独立目录，`config/` 全程只读。

**密钥（S7-A，2026-09-22 维护者决定 ①：不走审批，优先可用性）**：控制台现在可以直接写供应商密钥——详情
抽屉里的密钥表单：设置 / 更换是普通提交（不需要二次确认），清除走 `ConfirmTier` 的 `medium` 级（一次点击
确认，不需要重新输入密钥）。解析顺序：**控制台密钥 → `apiKeyEnv` 名下的 key 文件（`secrets/llm-provider-keys/<apiKeyEnv>`，R-24）→ 同名环境变量（已弃用）→ 无**（同一优先级用于
真实转发请求、「测试调用」与页面显示的 `credentialSource`）。密钥环境变量名现在是**可选**字段——纯控制台
密钥的供应商可以完全不配置它。传统路径仍然可用（会被控制台密钥覆盖）：

```bash
# 主机上，key 写成一个文件（文件名 = 页面里该供应商的 apiKeyEnv，若配置了的话；R-24：不再写进
# secrets/llm-proxy.env——那里的值仍生效但能被容器 inspect 看到，llm-proxy 会打弃用告警）
sudo sh -c 'umask 027; cat > "${NEXTTIME_DATA}/secrets/llm-provider-keys/ACME_API_KEY"'   # 粘贴 key 后 Ctrl-D
sudo NEXTTIME_DATA="${NEXTTIME_DATA}" sh scripts/host-env-init.sh   # 0640、组 10001
docker compose restart llm-proxy   # 启动时读 key 文件
```

接口：`PUT /api/llm-admin/providers/:id/secret {key}`（设置/替换；`POST` 同义，兼容原设计）、
`DELETE /api/llm-admin/providers/:id/secret`（清除，回退到环境变量或无）。密钥值**从不**出现在任何响应、
日志行、错误信息、审计记录或 `models.json` 里——`models.json` 自己的 `apiKey` 字段永远是字面模板字符串
`$CAPABILITY_HANDLE`，从不是真实密钥。密钥未配置时「测试调用」被拒绝（409 `credential_missing`），不会
向上游发空头。密钥写入 / 清除**不**重写 `models.json`（内容不受密钥影响）。

**密钥只发往它所属的上游（R-23，2026-10-02 复审）**：编辑供应商时改了上游地址（大小写、默认端口、末尾斜杠
不算改），该供应商的控制台密钥会被**先清掉**，需要在详情抽屉重新设置（审计：`provider_updated` 带
`upstreamBaseUrl: {from, to}`，另有一条 `provider_secret_cleared`，`reason: upstream_changed`）；改 api 种类、
鉴权头、模型、显示名、启停不影响密钥。`apiKeyEnv` 指向一个**已经有值**的环境变量时，只能与 yaml 或另一个
供应商已经为它配置的同一上游配对，否则 409 `api_key_env_not_allowed`——想把供应商指向别处，就清空
`apiKeyEnv` 改用控制台密钥，或由操作员在 yaml 里声明。指向一个**尚未设置**的变量名照旧允许（上面的传统路径：
先在页面建供应商，再由操作员按页面上的上游地址加那一行）。上游返回重定向时，转发与「测试调用」都按失败处理
（502 / 测试 error），不会把密钥带到重定向指向的主机。

**`make gen-models` 的关系**：仍然可用，且 `cli/gen-models.ts` 现在也合并 store（`docker compose run` 复用同一
服务定义，`/data/state` 同样挂着），输出与代理自己重写的一致；不再会把控制台加的供应商丢掉。llm-proxy
**启动时不写** models.json（只在不一致时记一行 warn 日志）——验收覆盖 `deploy/accept/docker-compose.fake.yml`
把它的 yaml 换成假 provider，必须不能覆盖生产 models.json。改了 yaml 仍需重建 llm-proxy（yaml 不热加载）+
`make gen-models`（或在页面里随便保存一个供应商，也会重写）。

**审计（只增不减）**：每次变更两条记录——llm-proxy 自己的 `level: "audit"` 结构化日志行（`docker compose logs
llm-proxy | grep '"level":"audit"'`），和内核平台审计一行（llm-proxy 经内部面 `POST /internal/llm-admin-audit`
写入，动作 `platform.llm_provider_created / _updated / _deleted / _tested / _secret_set / _secret_cleared`，
`resourceType: llm_provider`），两者都带令牌的 `jti`，与 `issue_llm_admin_token` 留下的
`platform.llm_admin_token_issued` 行对得上；均不含密钥。`report-usage.sh --by provider` 按 provider / model
汇总用量（§5.4 验收）。

**模型价格（遗留 1104）**：模型有价格，llm-proxy 才算得出每次调用花了多少钱（`computeCostUsd`，
`packages/llm-proxy/src/usage.ts`），工作区的日成本上限（下面的遗留 19 与 M2）才管得到它；没有价格的模型，
调用照样转发、照样记 token，只是这条用量不带费用，日成本上限不算它。供应商列表「模型」一列的「N 个没有价格」
标出这样的模型。设置：「编辑」供应商，每个模型行下方展开「价格」填四项，保存即生效（yaml 里的供应商在页面保存后成为一条覆盖，之后改 yaml 同名条目不再生效，见上面的合并规则）：

| 项 | 含义 |
|---|---|
| 输入 | 每百万个输入 token 的美元价，**不含**读缓存和写缓存的 token |
| 输出 | 每百万个输出 token 的美元价 |
| 缓存读取 / 缓存写入 | 每百万个从缓存读、写入缓存的 token 的美元价；供应商不单独收的填 0 |

- 四项要么都填、要么都空（都空 = 不设价格）；只填一部分时「保存」不可点，并说缺哪一项。只收数字，不收负数；
  单项超过 10000 美元会被当作填错单位拒掉（常见错误是把每 token 或每千 token 的价当成每百万填）。
- 按输入量分档的阶梯价（`tiers`：整次调用的输入侧 token——输入加两项缓存——超过 `inputTokensAbove` 时整次改按
  那一档算，越过几档就取门槛最高的那一档，与 yaml 里的书写顺序无关）只能写在 `llm-providers.yaml` 里；控制台在价格后面标出「另有 N 档阶梯」（供应商详情和编辑里的价格摘要都有），保存时原样保留，清空价格会连阶梯一起去掉。
- 新价格只算保存之后的调用，已经记下的用量不重算。

**遗留 19（I18「100% 时代理返回预算耗尽错误」）**：llm-proxy 每 `BUDGET_SYNC_INTERVAL_MS`（缺省 15 s）拉一次
`GET /internal/llm-budget-exhausted`——内核列出今天（UTC）已超 `task.daily_cost_budget_usd` 配额（jsonb 数字；
`null` = 不限；没有这一行读出厂值，M2 起是 $10）或 `LLM_DAILY_TOKEN_BUDGET` 的工作区——对这些工作区的每次补全在验证 Handle 后、接触上游前直接回
**402 `budget_exhausted`**（body 含 `scope` / `budget` / `spent` / `resetsAt`；用 402 不用 429 是因为两家 SDK 都会
对 429 自动重试）。每行带 `until`（下一个 UTC 零点），内核不可达时代理沿用上次集合但到点自动放行。内核事后止损
（Task `failed: budget_exhausted` + 撤销 Handle → 401）仍是兜底。

**M2（日成本上限的出厂值）**：`task.daily_cost_budget_usd` 的出厂值是 $10/天（UTC），只对升级后新建、
没有这一行的工作区生效；task 0017 给升级前已有的工作区写了 JSON `null` 行（`updated_by` 为空），它们照旧不限。
看一个工作区按哪个值算：`list_quotas` 的日成本一行，`isDefault: true` 是出厂值，`value: null` 是不限；同一行的
`used` 是 UTC 今天的花费（美元），`resetsAt` 是它重新算起的时刻（下一个 UTC 零点）。花费跨过 80% 的那批用量写一条 `BudgetWarning`
（`scope: workspace_daily`，`budget: workspace_daily_cost`；token 日预算的是 `workspace_daily_tokens`），
目前没有消费者把它推给人。新建工作区跑到 $10 停下时，由所有者在「模型与配额」里调高或设成不限。

**遗留 589（被拒的调用记成用量，模型一个字没答的结果不算数）**：
- **记录**：llm-proxy 每回一个 402 `budget_exhausted`，都先把这次调用记成一条 `llm_usage.status = 'refused'`
  的用量：0 token、0 费用，`refusal_scope` 是 `workspace_daily_tokens` 或 `workspace_daily_cost`，带
  `requestId` 和请求的模型（migrations/llm-usage/0003）。它立刻把记录送给内核，等内核收下（最多 5 s）
  才回 402。工作区不允许的模型回 403 `model_not_allowed` 时也这样先记一条，`refusal_scope` 是
  `workspace_allowed_models`（M1，见下）。模型不在供应商白名单的 403 照旧不计量。
- **判定「只被拒」**：至少一条 `refused`，且没有一条 `completed`；`error` 和 `client_closed`（遗留 161，见下）两边都不算。Worker 按它自己的会话
  判；入口 Turn 只看这个 Turn 自己的调用，而且只看入口会话的（Worker 替同一个人干活，它的调用也挂在这个
  Turn 上，不算）。命中后：
  - Worker Task：`report_task_result` 时 Task 失败 `model_refused`（平台失败），WorkerRun 终止、Handle 撤销，
    这次上报什么都不存；审计带 `modelRefused {scope, refusedCalls}`。
  - 评测试跑：`errored`，原因 `model_refused`，不判分，也不算哪一边没通过。
  - 目标：步骤 Task 这样失败后 GoalRun 暂停 `model_refused`（goal/0017）。不会自动恢复，预算重置或调高后
    由请求者继续。
  - 入口 Turn：只看预算拒绝，`workspace_allowed_models` 的拒绝不算。结束为 `failed`，`metadata.modelRefused` 记下预算和次数，对话里写一条 `system.model_refused`
    系统消息（哪个预算、什么时候重置）。用户先点了停止的，照旧是 `interrupted`。
- **统计**：`refused` 行不进 Task 的 token 数、预算和试跑费用；平台「运行状态」的调用次数不算它们；
  `scripts/report-usage.sh` 把它们单列在 `refused` 一栏，`calls` 只数真正发给供应商的。
- **送达超时**：5 s 内没送到，llm-proxy 照样回 402，打一行 warn `llm-proxy: refusal delivery timed out;
  answering 402, the record is resent in the background`，计数器
  `nexttime_llm_proxy_refusal_delivery_timeouts_total{provider}` 加一，记录留在队列里后台重送。这时内核可能
  已经按旧判定收下了结果：Task `completed`、试跑按空答案判分、Turn `completed` 却没有回复。迟到的
  `refused` 行只入库，不改已经结束的 Task / 试跑 / Turn。这里有意不做对账，先靠计数器和日志发现。
- **被拒之后又被回答**：402 的消息以 `out of budget` 开头。这个词在 pi 的不可重试列表里，pi 会先查这张表，
  所以消息里的数字含 500、502 之类时，pi 也不会把这次拒绝当成临时错误自动重试；模型看到 402，这一轮就此结束。
  剩下一个窗口：同一个会话（入口是同一个 Turn）被拒之后，又有一次调用被回答（预算在中途被调高，或跨过了
  UTC 0 点，而且客户端自己重试了）。回答的那条用量按批量送达，通常晚不到 2 s，内核暂时收不下时按退避最多晚 60 s；如果 Worker 恰好在这段时间里上报，
  内核会看到「只有被拒」，把它判成 `model_refused`，丢掉真实结果。这个窗口有意不补；真要补，就让被拒过的
  会话之后的回答也像拒绝一样先送达再回。

**M1（工作区允许的模型在 llm-proxy 生效）**：内核铸 Handle 时把工作区「模型与配额」里当时的允许列表写进 Handle
的 `mdl`（`<provider>/<模型 id>`；列表为空时不写，不限）。llm-proxy 查完供应商白名单、查预算之前看它：列表外的模型回
403 `model_not_allowed`（`scope: workspace_allowed_models`），先记上面那条 `refused` 用量，不转发上游；
`GET /v1/models` 只列允许的模型；日志一行 warn `llm-proxy: refused, model not allowed in the workspace`（带
provider、model、workspaceId）。收紧列表只对之后铸的 Handle 生效：在跑的 Worker、入口容器和 MCP / service 的
bearer Handle 用的是铸时的列表，升级前签的 Handle 没有 `mdl`、不受限，要立即生效就撤销重签（`release.md` §3.241）。
每个 Handle 都带着整张列表，所以列表写成 JSON 不能超过 6 KiB（`HANDLE_MODELS_CLAIM_MAX_BYTES`，约一百个模型）：
所有者的 `set_agent_policy` 回 400，平台的 `create_workspace` / `set_allowed_models` 回 409 `allowed_models_too_large`。
再长的列表会让 Handle 超出 Node 默认的请求头上限，带它的每个请求都在处理之前被回 431，审计和用量里都没有记录。
llm-proxy 只查 `model`，所以请求体里让供应商换模型的字段一律剥掉：Anthropic 的 `fallbacks` 和
`server-side-fallback-2026-07-01` beta，OpenAI 兼容路由的 `models`。剥掉时记的是 R-30 那行 warn，
`strippedParams` 里写着这个字段。转发上游的一律是检查过的对象重新序列化：同一个键写两次时，上游只看到检查过的那个值。

**遗留 161（慢客户端与中途断开）**：llm-proxy 始终按上游自己的速度把回答读完，不会因为客户端慢而暂停，也不会因为
客户端走了而中止。客户端还没取走的部分放在这个请求自己的缓冲里，缓冲有上限。
- **为什么不暂停读上游**：llm-proxy 一停读，TCP 背压会一直传到供应商。供应商前端一般有发送超时（nginx 缺省 60 s），
  超时后会先断流。这时这次调用只能记 `error`，OpenAI 那两种接口的用量只在最后一个事件里给，会记成 0。
- **中途断开**：客户端在回答没收完时断开（包括 Worker 被终止），llm-proxy 不再往它写，但**不中止上游**：照样把
  上游的回答读完（丢弃），按供应商给的完整用量记一条 `llm_usage.status = 'client_closed'`，打一行 info
  `client went away before the whole answer reached it`。不中止也是同一个原因：中止后用量记不全，客户端可以故意
  在快读完时断开，让日预算拦不住。代价是供应商会把没人读的回答生成完，上限和以前一样，是请求自己的 `max_tokens`
  和上游空闲超时。
- **客户端跟不上**：下面两条先到哪条就按哪条处理。llm-proxy 断开这个客户端，之后和中途断开一样：上游读完，
  记 `client_closed`，用量完整。
  - 积压超过**缓冲上限**（每个请求 8 MiB，不含内核的 socket 缓冲），打一行 warn
    `client fell further behind than the buffer limit; cutting it off`。上限管的是积压，不是回答的长度：正常读的客户端
    跟得上模型生成的速度（每秒几十 KiB），回答再长积压也接近 0。只有客户端不读、上游又发得很快时才会碰到；模型还在
    生成时停读的客户端会先碰到下面的停滞超时。llm-proxy 进程为慢客户端多占的内存因此最多是「并发请求数 × 8 MiB」。
  - 积压在 `CLIENT_STALL_TIMEOUT_MS`（缺省 15 s）内没取走，打一行 warn
    `client left the answer untaken for the stall timeout; cutting it off`。从客户端开始跟不上时算起，取走积压就重新
    计时；回答结束后还没取走的部分也按这个时间算。这个值和 `UPSTREAM_IDLE_TIMEOUT_MS` 在同一处设置（llm-proxy 的
    env 文件），应明显短于供应商的发送超时。
- **记账时机**：上游读完后，要等客户端取走全部回答（最多等停滞超时）才能判断是 `completed` 还是 `client_closed`，
  所以用量记录会在这之后才发出。
- **统计**：`client_closed` 行和 `completed` 一样计入预算、Task 的 token 数、试跑费用、平台「运行状态」的调用次数和
  `scripts/report-usage.sh` 的 `calls`；只是不算「模型回答过」。上游自己出错时记 `error`，不管客户端还在不在。

| 现象 | 原因 | 处理 |
|---|---|---|
| 页面顶部「状态目录不可写」 / 写入 503 `store_unwritable` | `${NEXTTIME_DATA}/llm-proxy` 不存在或不归 10001（Docker 代建的是 root） | 运行 `scripts/host-llm-proxy-init.sh`，`--force-recreate llm-proxy` |
| 保存成功但列表显示 `modelsJsonError: EACCES` | `${NEXTTIME_DATA}/models` 不存在或不归 10001（Docker 代建的是 root） | 重跑 `scripts/host-env-init.sh`，`--force-recreate llm-proxy`；临时用 `make gen-models` 手动重写 |
| 「测试调用」409 `credential_missing` | 该供应商既没有控制台密钥，`apiKeyEnv`（若配置了）既没有 key 文件、`secrets/llm-proxy.env` 里也没设 | 在详情抽屉设置控制台密钥，或按上面写 key 文件并 `restart llm-proxy`（文件读不了时日志有 `could not be read`：重跑 `scripts/host-env-init.sh`） |
| 测试：补全 ok、工具调用 error | 上游不支持函数调用 / 该模型不支持 `tool_choice` | Worker 与门工具依赖工具调用，换模型或换端点；补全 ok 只说明鉴权与路由对了 |
| 新供应商在工作区「模型与配额」里看不到 | models.json 未重写（见 `modelsJsonError`）或浏览器缓存 | 刷新平台页看 `models.json 已于 … 重写`；内核每次调用都重读该文件，无需重启 |
| `/api/llm-admin/*` 403 | 缺 `X-Requested-With` 头（非控制台调用） | 只有控制台会调这些端点；脚本化管理请用 `issue_llm_admin_token` 拿令牌并带上该头 |
| `/api/llm-admin/*` 401 `token_expired` | 令牌 5 分钟到期 | 控制台自动重取一次；持续 401 检查 caddy → llm-proxy 与 `config/handle.pub` 是否同一密钥对 |
| Task 失败「模型调用被平台拒绝」（`model_refused`）/ 目标暂停 `model_refused` / 对话里「模型调用被平台拒绝」 | 工作区当天的 token 或费用配额用完了，llm-proxy 拒绝了这次的每一个模型调用（遗留 589）；或者 Worker 请求的模型不在工作区允许的模型里（M1，审计 `modelRefused.scope` 是 `workspace_allowed_models`，llm-proxy 日志 `refused, model not allowed in the workspace`） | 预算：等下一个 UTC 零点重置，或调高配额：费用配额在工作区「模型与配额」；`LLM_DAILY_TOKEN_BUDGET` 在 kernel.env，改它是主机变更。模型：在「模型与配额」把它加进允许的模型，或改 WorkerDefinition 固定的模型。暂停的目标由请求者继续 |
| 对话里「智能体正在重新连接平台」，消息没有处理完 / agent-host 日志 `modelRefusal: "unbound_source"` / 工具错误以 `unbound_source:` 开头 | llm-proxy 或内核按来源绑定拒绝了入口容器的请求：这个容器的地址上还没有、或已经没有绑定（容器刚换，或绑定写入失败），遗留 168 | 偶尔一次是正常的，请人再发一次即可。持续出现时，查 worker-supervisor 日志里的绑定写入和对账，以及 `env-source-binding` 自检 |
| 对话里「模型调用被拒绝」「模型服务在限流」「模型调用失败」，消息没有处理完 / agent-host 日志 `the Turn's last model call ended in an error`，`modelRefusal` 是 `refused` / `rate_limited` / `upstream_error` | 入口智能体这一轮的最后一次模型调用出错了（遗留 1066）：`refused` 是 llm-proxy 或供应商回了 4xx（模型不在允许列表、请求体太大或不合法——包括对话超过模型的上下文上限——或供应商拒绝）；`rate_limited` 是 429；`upstream_error` 是 5xx、连不上或没有状态码（llm-proxy 的 `upstream_key_invalid` / `upstream_not_configured` 也是 502）。pi 自己的重试已经用完。这个值是容器里 pi 的记录，没有和 llm-proxy 核对 | 限流和偶发的上游出错，请人过一会儿再发。被拒、而对话已经很长时，请人开一个新对话再问（上下文超过模型上限时供应商回 400，也归「被拒」，对话里的提示也这样说）。持续出现时按时间查 llm-proxy 日志和 `llm_usage` 里这个工作区当时的行，看 llm-proxy 实际回了什么；被拒时先查工作区「模型与配额」的允许模型和预算（这一轮入口智能体的模型调用全被预算拒绝时，对话里显示的是「模型调用被平台拒绝」，见上面那一行；模型这一轮先回答过、后来预算才用完的，显示的是这里的「模型调用被拒绝」，`llm_usage` 里这一轮（`turn_id`）最后的行是 `refused`，`refusal_scope` 写着是哪个预算） |
| `nexttime_llm_proxy_refusal_delivery_timeouts_total` 在涨 / llm-proxy 日志 `refusal delivery timed out` | llm-proxy 5 s 内没能把拒绝记录交给内核（内核慢或连不上） | 先查内核健康和 `/internal/llm-usage` 有没有报错；同一时段结束的 Task、试跑、Turn 可能按旧判定收了空结果，对照 `llm_usage` 里该工作区 `status = 'refused'` 的行人工复核 |
| 从旧版本升级后密钥表单一直显示「待配置」 | 主机仍是升级前的目录布局（`models.json` 还在 `config/` 下） | 按 `docs/runbooks/release.md` §3.2 做一次性目录迁移 |

## 13. 运行层（S7-E，P-C；docs/platform-admin-design.md §6.5 / §6.7）

`docs/development-tasks.md` §5d S7-E。本节的能力——`runtime_inventory` / `list_runtime_images` /
`set_active_runtime_image` / `rollback_runtime_image` / `roll_entry_containers` / `pi_drift` /
`platform_status`（`application/platform/runtime.ts`），均 `scope:'platform'`、仅管理员——现在**控制台也有页面**
（S7-E-page）：`#/platform/runtime`「运行层」（活动镜像详情、镜像清单 + 设为活动 / 回滚、常驻容器盘点
+ 现在重建空闲的、pi 漂移面板）与 `#/platform/status`「运行状态」（服务健康、备份状态、30 天用量、最近
平台审计，页面可见时每 30 秒自动刷新）。下面给的 `curl` 调用方式仍然有效——两条路径读写同一批能力，
没有页面专属的逻辑；脚本化操作（CI、批量重建）继续用 `curl`，人工排查优先用页面。

**`docker-socket-proxy-images`（fix/supervisor-images-proxy，v0.16.2）**：`list_runtime_images` /
`runtime_inventory` / `set_active_runtime_image` / `rollback_runtime_image` 最终都要 worker-supervisor
的 `GET /images`（`docker-client.ts` `listImages`/`inspectImage`）——这条 v0.16.1 上主机实测过：
worker-supervisor 原有的 `docker-socket-proxy` 连接不放行镜像请求，这几个能力全部因 403 "Request
forbidden by administrative rules" 失败关闭（内核已按 `runtime_unreachable` 处理，不会崩，但页面/
`cap` 调用全部报错）。v0.16.2 起 `GET /images` 改走一个专用的第四个代理实例
`docker-socket-proxy-images`，只放行读镜像清单和读一个镜像这两种请求（规则在
`deploy/docker-proxy-images/`，遗留 1281）；不并进既有的 `docker-socket-proxy`，因为那个负责起停容器，
agent-host 也在用。**从旧版本升级到 v0.16.2 的主机**，除了照常 `docker compose build worker-supervisor` +
`docker compose up -d`，一定要把新代理也一起启动、并让 worker-supervisor 用新的
`DOCKER_IMAGES_HOST`/`dockerapi-images` 网络重建（`docker compose up -d` 单跑
`docker-socket-proxy-images` 是不够的，worker-supervisor 容器本身也要重建）：

```bash
docker compose up -d docker-socket-proxy-images worker-supervisor
docker compose ps docker-socket-proxy-images worker-supervisor   # 都应为 healthy
```

**构建镜像仍在主机 / CI**（已否决在页面里构建，design §11）：

```bash
sh scripts/build-images.sh worker-runtime   # 导出 PI_VERSION / PLATFORM_EXTENSION_VERSION / BUILT_FROM，
                                            # 打 ai.nexttime.* 三个 label，并另打 :pi-<版本> tag
```

**镜像 allowlist（P1-a 修复，2026-09）——想日后能回滚到某个 build，先给它打一个不会被覆盖的 tag**：
`docker compose build` 每次都把 `nexttime-ai-worker-runtime:latest`（或 compose 里配的那个 tag）
指向新构建的镜像，旧 build 就此**掉 tag、只剩 digest**——`set_active_runtime_image`/`rollback_runtime_image`
现在都会先查 worker-supervisor 自己的 allowlist（`WORKER_IMAGE_ALLOWLIST` env，
`isImageAllowed`/`config.taskImageAllowlist`，跟 `/task/spawn`、`/resident/spawn` 的 403 判断同一份），
一个 digest 永远不可能出现在这份 allowlist 里（allowlist 只装名字/tag；本机构建的 worker-runtime 不推 registry，
发版 CI 发布的签名镜像经 `apply-release.sh --pull` 拉下后也重打成本地名，没有可配的 digest）——所以只剩 digest 的旧 build**再也回不去**，"设为活动"/回滚都会 409
`image_not_allowed`。构建后立刻给它一个不会被下次构建覆盖的 tag，再加进 allowlist：

```bash
docker tag nexttime-ai-worker-runtime nexttime-ai-worker-runtime:v0.16.0   # 或用 $BUILT_FROM/commit 做 tag
# .env: WORKER_IMAGE_ALLOWLIST=nexttime-ai-worker-runtime:v0.16.0（追加式，WORKER_IMAGE 自身始终在 allowlist 里）
docker compose up -d --no-build --no-deps --wait worker-supervisor   # 重建才读到新的 WORKER_IMAGE_ALLOWLIST
```

**调用方式**（`scope:'platform'`：登录拿 cookie，不带 `X-Workspace-Id`——见 `web-console.md` §"凭证"）：

```bash
COOKIE=$(curl -s -i https://<host>:8443/api/auth/login \
  -H 'content-type: application/json' -H 'X-Requested-With: nexttime' \
  -d '{"login":"admin","password":"<密码>"}' \
  | grep -i '^set-cookie:' | sed -E 's/^[Ss]et-[Cc]ookie: ([^;]+);.*/\1/')

cap() { # $1 = capability 名, $2 = JSON 参数（缺省 {}）
  curl -s https://<host>:8443/api/cap/"$1" \
    -H "cookie: ${COOKIE}" -H 'X-Requested-With: nexttime' -H 'content-type: application/json' \
    -d "${2:-{}}"
}
```

**盘点**（`runtime_inventory`）：活动镜像（设置值，或未设时 worker-supervisor 自己的 `WORKER_IMAGE` env 缺省，
`activeImageSource: "setting" | "env_default"`）、镜像清单（`list_runtime_images`，只列带上面三个 label 的
镜像）、每个入口容器（用户、工作区、启动时间、是否空闲 `lastTouchedAt`）及其 `needsRebuild`：

```bash
cap runtime_inventory | jq '{activeImage, activeImageSource, images: [.images[]|.tags], residentContainers}'
```

**"待重建"是什么（决定 E2）**：`needsRebuild` 比较的是**镜像 id**（`docker inspect` 的 `Image`/`Id` 字段，
`sha256:...`），不是 tag——同一个 tag 重新构建（或重新拉取重打）也会换一个 id，只比 tag 会漏判。
派生是**实时**的（每次调用现算，never 存表），不建任何"待重建"状态列。

**滚动重建不是"拒绝新 Turn"（决定 E2）**：入口容器在自己的**下一次** Turn 开始时，`spawn()` 发现请求的镜像
和容器当前标签不一致就自然重建（跟 Handle 轮换、Skill 集合变化走同一条"规格漂移重建"逻辑）——正在进行的
Turn 不受影响。**没有 draining 状态**，也不会拒绝新 Turn；只有测试证明存在缝（例如"待重建"的容器长期无人
发言）才会加更强的机制，S7-E 尚未加。遗留 422（白名单启动）之前的 worker-supervisor 起的容器还是旧的挂载布局，
容器上没有 `nexttime.runtime-contract` label：镜像名没变也在下一轮重建；活动镜像本身不兼容时（见下表
`runtime_image_incompatible`）继续用这个旧容器，worker-supervisor 记一行 warn。

**设为活动镜像 / 回滚**：

```bash
cap set_active_runtime_image '{"image":"nexttime-ai-worker-runtime:<tag>"}'   # 必须在 list_runtime_images 里，否则 409 image_not_in_inventory；必须在 WORKER_IMAGE_ALLOWLIST 里，否则 409 image_not_allowed（P1-a）——传 digest 几乎必错，见上面的"镜像 allowlist"
cap rollback_runtime_image                                                    # 改回上一个 platform_settings 版本的值；无历史则 409 no_previous_settings_version；那个值如果已被踢出 allowlist 则 409 image_not_allowed（P1-a，不会盲目改设置）
```

设置本身立即生效于*之后*的 spawn（design §8）；已运行的入口容器按上一段"下一次 Turn 自然重建"收敛。控制台
`#/platform/runtime` 页面对不在 allowlist 里的镜像直接置灰"设为活动"按钮（P1-a-page），不用等 409。

运行时契约与本版不符的镜像（遗留 422 之前构建的没有 `ai.nexttime.runtime-contract` label，S11 GO18a 遗留之前构建的
是 2，本版要 3；`list_runtime_images` 里 `runtimeCompatible: false`）起不了容器：`set_active_runtime_image`、`rollback_runtime_image` 以它为目标、
`roll_entry_containers` 在它是活动镜像时，都返回 409 `runtime_image_incompatible`，不改设置、不停容器。运行层页
把这类镜像标成「不兼容」并置灰「设为活动」；活动镜像本身不兼容时页面顶部提示该换哪个镜像，「现在重建」置灰。
`runtimeCompatible: null` 是旧版 worker-supervisor 说不清，内核不拒绝。所以**只回滚运行时镜像**只在新旧两个镜像契约相同时走得通
（pi 1.1.0 和 1.11.0 都是 3，步骤在 `pi-upgrade.md` §7）；契约不同就整版回滚（代码、镜像、worker-supervisor 一起，`release.md`）。

**`roll_entry_containers`（加速项，仅此而已）**：只停"待重建 **且** 内核自己的 Turn 台账（`activities`
`kind='agent_turn' and status='running'`）里没有进行中 Turn"的容器；忙的容器永远跳过（`skipped_in_flight`），
已经最新的跳过（`skipped_up_to_date`）。不给参数 = 处理当前每一个"待重建"的容器；给 `principalIds` 只处理
这些：

```bash
cap roll_entry_containers                                   # 全部待重建且空闲的
cap roll_entry_containers '{"principalIds":["<uuid>"]}'     # 只处理这些
```

**`pi_drift`（决定 E3；2026-09-26 起是运行层页「pi 运行时」卡片的数据源）**：比较本版期望的 pi（内核镜像
内置的 `pi.version`，`packages/kernel/Dockerfile` 拷到 `/app/pi.version`、`PI_VERSION_FILE` 指向它——**不出网**，
也不再需要人工拷贝 CI 产物）与活动镜像自带的 `ai.nexttime.pi-version` label。`consistent` = 活动镜像就是本版的
pi，卡片再按 `runtime_inventory` 的 `needsRebuild` 给出「一键升级 N 个常驻智能体」（即
`roll_entry_containers` 全量，空闲的立即停、下一轮重建，忙碌的在下一轮开始时收敛）；`drifted` / label 为
`dev`（没用 `scripts/build-images.sh` 构建）= 卡片直接给出要在主机执行的构建命令。

**`platform_status`（决定 E4）**：内核直接探测（2 秒超时）`llm-proxy` / `worker-supervisor` 的 `/healthz`；
`egress-proxy` 的 healthz 按设计是 loopback-only（隔离边界，`packages/egress-proxy/src/index.ts`），**不探测**，
固定报 `unknown`；门实例健康读的是已有的 `list_gate_instances` 最近一次检查结果，不重新探测；30 天跨工作区
`llm_usage` 汇总（成本 + token）；最近 50 条平台审计。`backup`（2026-10-02 复审 D-28）读 backup 服务写的
`backups/last-success`（只读挂进内核的就这一个文件），`status` 三值：`fresh` / `stale`（与
`scripts/check-backup-freshness.sh` 同一个 26 小时上限）/ `unknown`（标记文件不存在、读不到或解析不了——
原因写在 `detail` 里，`lastSuccessAt` 与 `stale` 为 `null`）。控制台 运行状态 页的「备份」卡片就是它；
它只看新鲜度，"backup 服务在跑、dump 还在盘上"两项仍只有主机上的脚本能查（`backup-restore.md`）。

```bash
cap platform_status | jq '{health, backup, llmUsage30d}'
```

| 现象 | 原因 | 处理 |
|---|---|---|
| `runtime_inventory` / `list_runtime_images` 等返回 409 `runtime_unreachable`，worker-supervisor 日志里 `GET /images` 是 502 `docker_upstream_error`（v0.16.2） | `docker-socket-proxy-images` 没起、不 healthy，或 worker-supervisor 还是旧容器（没有 `DOCKER_IMAGES_HOST`/`dockerapi-images`） | 见上面"`docker-socket-proxy-images`"一节的两条命令；`docker compose ps docker-socket-proxy-images` 确认 healthy，`docker compose exec worker-supervisor env \| grep DOCKER_IMAGES_HOST` 确认新 env 已生效（没有就是容器没重建）；都对就看这个代理的日志里有没有 403（`host-gatekeepers.md`「docker 门前面的代理」） |
| `set_active_runtime_image` 返回 409 `image_not_in_inventory` | 镜像没建，或建的 tag/digest 和传的不一致 | 先 `list_runtime_images` 核对，再 `docker compose build worker-runtime`（记得先 export 三个版本变量） |
| `set_active_runtime_image` / `rollback_runtime_image` 返回 409 `image_not_allowed`（P1-a） | 目标镜像不在 worker-supervisor 的 `WORKER_IMAGE_ALLOWLIST` 里——常见于重建覆盖了旧 tag，只剩 digest | 给这个 build 打一个专属 tag、加进 `WORKER_IMAGE_ALLOWLIST`、重启 worker-supervisor（见上面"镜像 allowlist"一节）；digest 永远进不了 allowlist，不要传 digest |
| `set_active_runtime_image` / `rollback_runtime_image` 返回 409 `runtime_unreachable` | 内核连不上 worker-supervisor（`SUPERVISOR_URL`），拒绝盲目设置 | `docker compose ps worker-supervisor`；确认内核与它同在 `control` 网络 |
| `rollback_runtime_image` 返回 409 `no_previous_settings_version` | `platform_settings` 从未写过第二次 | 正常——第一次设置活动镜像后没有"上一个值"可回滚 |
| `runtime_inventory` 里 `activeImageInfo` 是 `null` | 活动镜像的 tag/digest 不在 `list_runtime_images` 里（自定义镜像没打三个 label，或 worker-supervisor 连不上） | 检查镜像是否带 `ai.nexttime.*` label；`residentContainers[].needsRebuild` 此时恒为 `false`（不猜） |
| `platform_status.health` 里 `llm-proxy` / `worker-supervisor` 是 `down` | 服务没起，或内核到不了 `KERNEL_LLM_URL` / `SUPERVISOR_URL` | `docker compose ps`；确认内核与这两个服务同在 `control` 网络 |
| `roll_entry_containers` 全是 `skipped_in_flight` | 用户确实在用 | 符合预期——加速项不抢占正在进行的 Turn；等 Turn 结束，或等其自然下一次 spawn 收敛 |
| 入口对话或 Worker 一启动就失败（遗留 422）：`docker compose logs worker-supervisor` 里有 `resident/spawn refused: runtime_image_incompatible`（或 `task/spawn …`，带 `image`、`found`）；agent-host 日志与被拒的那轮写的是 `POST /resident/spawn returned 409 runtime_image_incompatible`；Worker 的平台审计 `worker_run.spawn_failed` 的 `reason` 是 `runtime_image_incompatible` | 活动镜像的 `ai.nexttime.runtime-contract` 与本版不符（白名单启动之前构建的没有这个 label，S11 GO18a 遗留之前构建的是 2，本版要 3），与本版 worker-supervisor 的挂载布局或 env 契约不兼容（`docs/runbooks/pi-upgrade.md` §2.6）；worker-supervisor 拒绝起容器，不动正在跑的 | `sh scripts/build-images.sh worker-runtime` 用本版重建，`set_active_runtime_image` 设为活动（运行层页「设为活动」）；运行层页把这类镜像标成「不兼容」，内核也拒绝把它设为活动；要回到 422 之前就整版回滚，worker-supervisor 一起 |
| 入口容器一启动就退出，容器日志 `nexttime-selfcheck check=models_json result=fail reason=empty_mount`（遗留 422） | 起它的 worker-supervisor 比镜像旧，没有把 `models.json` 挂到 `/opt/nexttime/models.json`，镜像里那个位置只有空占位：发版应用时拉完镜像、还没重启服务的那段时间，或者只回滚了 worker-supervisor、没回滚镜像 | 把发版应用做完（`docker compose up -d`）；要回滚就整版回滚，镜像和 worker-supervisor 一起 |
| 一轮对话显示中断（Worker 则是运行失败），容器日志末尾是 `nexttime-runtime check=model_address result=fail …` 或 `nexttime-runtime check=pi_agent_dir result=fail …`（遗留 1159） | 平台扩展主动停下运行时：这次模型请求的地址不是平台 `models.json` 给的 llm-proxy 地址，或换会话时 pi 的配置目录没能恢复原样（`docs/runbooks/pi-upgrade.md` §2.6） | 请求没有发出，也不用修容器：再发一条消息会起新容器，配置从头重建。同一用户反复出现时，查看那几轮的工具调用 |
| Worker 运行失败，容器已经不在了，要知道是不是平台自己的检查停下的（遗留 1163） | Worker 容器一结束就被删，它的日志跟着没了 | `docker compose logs worker-supervisor \| grep 'task container finished'`，按 `workerRunId` 找那一行看 `checks`：列出失败或告警的 `nexttime-selfcheck` / `nexttime-runtime` 行，含义见上面两行。`[]` 是没有检查失败，要看任务自己的结果；没有 `checks` 是日志没读到（同一 `workerRunId` 有一条 `task container output could not be read after exit`），或容器已被别处删掉；`check=unrecognized` 是镜像与 worker-supervisor 不同版。worker-supervisor 停着的时候结束的 Worker 没有这一行，它的容器也还在，直接看容器日志。不许出网的运行（定时任务、评测、规划、评审）每次都会带 `check=egress_via_proxy result=warn reason=proxied_request_failed`，这是正常的，不用去查代理。行里只有固定的检查名与原因，`vars=` 后面的变量名不记。Worker 自己的 shell 也写得到容器输出，所以这几行是线索，不是证据 |
| `platform_status.backup.status` 是 `stale` | 超过 26 小时没有成功的备份 | `docker compose logs backup`；在检出目录跑 `sh scripts/check-backup-freshness.sh` 看是哪一项 FAIL（`backup-restore.md`） |
| `platform_status.backup.status` 是 `unknown` | 看 `detail`：`no backup marker`（还没成功过一次，或内核容器是 D-28 之前建的、没有这个挂载）/ `not readable`（主机文件不是 0644）/ `is a directory`（文件不存在时内核先起来了，Docker 在那里建了目录）/ `no timestamp= line`（空标记：还没成功过一次） | 依次：等下一次 `BACKUP_TIME` 或手动跑一次备份；`docker compose up -d kernel` 重建内核；`backup-restore.md`「备份状态（控制台）」一节的修复步骤 |

## 14. 能力包与模块管理（P-B2b → S11 P1-C / P1-D / P1-E）

`docs/platform-admin-design.md` §6.4；`docs/development-tasks.md` §5d S7-D；S11 P1-C / P1-D（Pack Contract v1，
`docs/s10-evolution-plan-2026-10-04.md` §6）。**能力包 = 一组按版本发布的组成部分**：每个版本一份清单
`packs/<name>/<version>/pack.yaml`（`schema: 1`、`name`、`version`、`summary`、`notes`、`breaking`、
`components`，可选 `requires`——要用到的系统，见 §14.6），组成部分有三类，至少一个：
- `components.ontology: [{family, domainPack}]`——把 `ontology/<domainPack>`（`add-domain-pack.md` 讲的同一种文件）
  发布进本体族 `family`；
- `components.skills: [<name>]`——发布同目录 `skills/<name>.md` 里的 Skill（P1-D，格式见 §14.5）；
- `components.workers: [<name>]`——发布同目录 `workers/<name>.yaml` 里的 Worker 定义（P1-D，格式见 §14.5）。

字段与规则的唯一定义在 `packages/kernel/src/application/packs/manifest.ts`（单份清单）与 `registry.ts`（目录布局、
Skill / Worker 文件与跨清单规则）：目录名就是包名和版本号，清单里的 `name` / `version` 必须与目录一致；版本号从 1
连续；一个组成部分（本体族、Skill 名、Worker 名）只属于一个包；某个版本带的组成部分，之后每个版本都必须继续带着它。
安装时按本体、Skill、Worker 的顺序逐项发布（Worker 挂载的 Skill 先装好）。`summary` 与 `notes` 是写给工作区所有者看的（控制台能力包详情和
安装审阅框原样显示），用平常话说装上能得到什么、升级要注意什么，类型名和实现细节写在域包文件自己的注释里。
**模块 = 每个版本都只有一个本体组成部分、且族名等于包名的能力包**（不再有单独的 `ontology/modules.yaml` 索引）。

- 平台页「模块」（`#/platform/modules`，仅管理员）列出本部署带的模块、装到了几个工作区、哪些工作区有新版可用，
  并设「默认模块」（新建工作区自动装哪些）。
- 工作区 owner 在侧栏「能力 → 能力包」安装 / 升级：没装过的在「可安装」页签（`#/govern/catalog/packs`；旧链接
  `#/govern/catalog/modules` 仍落到这里），装过的在「已安装」页签（默认打开，能升级的写着「可升级到 vN」）。先在确认框里审阅（`preview_pack_install`：每个本体新增、修改、去掉哪些类型，经过
  哪些版本、有没有不兼容升级，工作区里有多少对象 / 关系用到要去掉的类型），会改变权限边界的项逐项勾选后，
  `install_pack` 带着审阅过的摘要（`reviewedDigest`）安装；审阅之后内容或工作区变了一律不装（409
  `version_changed` / `change_plan_changed`），确认框自动换成现在的样子。每次安装在「安装记录」页签里
  留一条，可以整条撤销。

**这与 `add-domain-pack.md` 的关系**：那份手册讲的 `seed-domain-pack` CLI（主机 `config/ontology/`，
`DOMAIN_PACK_DIR`）是操作员手动往**某一个**工作区塞一个领域包的旁路，不经过 `packs/`，也不留安装记录；
控制台「能力包」页只会按哈希认出它（对上某个包版本就显示那个版本，对不上就是「已定制」，见下）。凡是要让
owner 在控制台里审阅后「安装 / 升级」的内容，都必须走本节——进 `packs/` 并随镜像发布，或者作为本部署附加的包放进
主机 `config/packs/`（§14.10）。

**"已安装版本" 怎么判定**：内核不存安装状态，每次调用都现算——每个组成部分：把各版本里该族的定义文件（或
Skill / Worker 文件）按发布时相同的解析路径读出，规范化 JSON 后 sha256（`contentDigest`，`sha256:` 前缀），与工作区
当前发布的内容比（本体族比当前发布的定义，Skill / Worker 比最新发布的那一版）；整个包：一个版本的所有族都对上（该版本还没有的族必须在工作区里也没有）才算装的是这个版本。对上最新版
是「已是最新」，对上更早的是「可升级到 vN」，都对不上是「已定制」（只装了一部分，或在能力包之外发布 / 改过）。
这意味着**改一个已发布版本对应的文件内容，等价于让所有装着这个版本的工作区立刻变成「已定制」**——不要这样做；
要改内容，发布成新版本。

**两套版本号，不要混用**：`ontology_versions.version` 是每个工作区里每个本体族自己的发布计数（每发布一次 +1，
同内容重复发布也占号），和能力包自己的版本号是两回事——控制台「已装版本」显示的永远是按哈希匹配到的**包**版本号。
安装 / 升级都是**直接发布到最新版本**（一次安装一次发布，不会先装 v1 再一级一级升级）；跨过的版本里有
`breaking: true`，或工作区当前「已定制」，审阅框会明说，审阅过的摘要就是确认。API 上的 `install_module` /
`upgrade_module` 保持原样：仍按最新版本安装、仍要 `confirm: true`，会改变权限边界的版本它们不装（400
`change_confirmation_required`，改用 `install_pack`）。

### 14.1 加一个能力包的新版本

```bash
# 1. 写新版本的本体文件（identityKey / linkType domain-range 等，见 add-domain-pack.md §2）
cp <pack>-v3.yaml ontology/<pack>-v3.yaml

# 2. 写这一版的清单：目录名就是版本号，紧接上一个（不能跳号，加载时会报错）
mkdir -p packs/<pack>/3
cat > packs/<pack>/3/pack.yaml <<'YAML'
schema: 1
name: <pack>
version: 3
summary: 这个包是什么（一句话，写给工作区所有者；列表和详情显示最新版本的）
notes: 这版带来什么、升级前要注意什么（写给工作区所有者，详情和安装审阅框里原样显示；不写类型名和实现细节）
breaking: true   # 已有的 ObjectType/LinkType 形状变了，旧 Fact/Link 不一定还满足；纯新增填 false
components:
  ontology:
    - family: <pack>
      domainPack: <pack>-v3.yaml
YAML

# 3. 本机校验整个 packs/（加载真实目录，不需要数据库）
pnpm --filter @nexttime/kernel exec vitest run src/application/packs/registry.test.ts src/application/platform/modules.test.ts

# 4. 重建并滚动 kernel（镜像里的 /app/packs（PACKS_DIR）与 ontology/ 是唯一来源，DOMAIN_PACK_DIR 无关）
docker compose build kernel
docker compose up -d kernel   # 无新迁移；等 healthy（§4.1）
```

不重建 kernel 的后果：`list_packs` / `list_modules` / `list_workspace_modules` 仍按旧镜像里的 `packs/` 回答，
新版本对控制台不可见，安装仍只会装到旧镜像里的最新版本。

**首次建一个全新能力包**：`packs/<name>/1/pack.yaml`，`name` 全新（小写字母开头，小写字母和数字，用 `-` 连接），它的本体族不能已经
属于别的包；`breaking` 随意——v1 没有更早的版本可破坏，审阅时也不会按不兼容升级提示。同上重建 kernel。
包名与族名相同、且每个版本只有这一个本体时，它同时是一个模块（出现在平台页「模块」，可设为默认模块）。

### 14.2 设默认模块

平台页「模块」每行一个「默认安装」勾选框，勾上即调用 `set_default_modules`（立即生效，仅对**之后新建**的
工作区）——`create_workspace` 在同一事务里以新 owner Principal 把每个默认模块装到它**当前的最新版本**
（先例见 `create.ts` `seedPlatformMetaOntology` 那段），记成平台代为安装的安装记录。已存在的工作区不受影响，
也没有批量补装的入口——owner 自己在「能力包」里装。

### 14.3 验证

```bash
# 1. packs/ 与哈希对得上（本机跑单测，不需要数据库）
pnpm --filter @nexttime/kernel exec vitest run src/application/packs/registry.test.ts src/application/platform/modules.test.ts

# 2. 控制台：平台页「模块」能看到新版本 + notes + breaking 标记；某工作区「能力包 → 已安装」里这个包
#    显示「可升级到 vN」，打开它点「升级到 vN…」：确认框列出经过的版本、每个本体的类型变化；有不兼容升级或「已定制」
#    会黄字提示，有改变权限边界的项要逐项勾选后才能升级；装好后「查看安装记录」打开安装记录里的这一条
```

### 14.4 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 新版本在「能力包」页 / 「模块」页看不到 | 没重建 kernel（镜像里的 `packs/` 与 `ontology/` 才是来源） | `docker compose build kernel && docker compose up -d kernel` |
| 「能力包」页、「模块」页都报「内核出错」，设了默认模块时新建工作区也失败 | `packs/` 整体校验不过（清单字段错、版本跳号、目录名与清单不一致、一个族出现在两个包、后一版丢了前一版的族、`domainPack` 文件不存在）——整份注册表一起拒绝，不会半装 | 内核日志里有具体是哪个文件哪条规则；修正后按 §14.1 第 3 步本机校验再重建。仓库里的 `packs/` 由 CI 的同一组测试把关，正常发布的镜像不会出现 |
| `install_module`/`upgrade_module` 返回 400 `module_confirm_required` | 该工作区当前是「已定制」，或从当前已装版本到最新版本之间（含最新版本本身）存在 `breaking: true` 的版本 | 控制台走「能力包」页的审阅即可；CLI/脚本自己带上 `confirm: true` 重试 |
| `install_module`/`upgrade_module` 返回 400 `change_confirmation_required` | 这一版会改变权限边界（例如新增、去掉或放宽动作类型），要逐项确认，这两个能力做不到 | 改用控制台「能力包」页（或 `preview_pack_install` + `install_pack` 带 `confirmedOrdinals`）；只有人能确认，服务账号带确认会 403 |
| 服务账号（API key）调 `install_pack` / `install_module` / `upgrade_module` / `roll_back_change_segment` / `verify_change_segment` 返回 403 `forbidden` | 这五个能力只能由人执行（遗留 407）：安装、升级、撤销、核验都要落到一个人的名下，服务 Principal 的 key 不再能代替 | 改用人的会话：控制台「能力包」页 / 「安装记录」，或 owner 自己的会话调用 |
| 升级后版本号（`installedVersion`）没变 | 目标（最新）版本文件内容与当前已装内容完全一致（哈希相同），不新增 `ontology_versions` 行，也不留安装记录 | 预期行为，不是 bug；要真正推进，改文件内容后发布成新版本 |
| 一个工作区显示「已定制」 | 有人绕过 `install_module`/`upgrade_module`，直接用 `propose_ontology_change`/`publish_ontology_version` 发到了这个模块 family 的 id（`deriveOntologyPackId(name)`），或同一索引版本的内容被重复发布导致 `ontology_versions.version`（DB 发布计数）与索引版本号不再一一对应——两者本来就是两套编号，见 §14 开头 | 预期能检测到的情况，不是错误；「已装版本」显示的是按哈希匹配到的**索引**版本（匹配不上就是 `null`/已定制），不是 `ontology_versions` 的行号；owner 升级时会被要求 confirm |
| 安装 / 升级返回 409 `skill_name_conflict`，控制台说「这个能力包里有一个 Skill 和工作区里另一个已发布的 Skill 同名」 | 工作区里已经有一个不是这个包装的、同名且已发布的 Skill（Worker 按名字挂载 Skill，已发布的 Skill 名在工作区内唯一；包里的 Skill 有自己固定的 id，和手建的那个不是同一个）；`details.skillName` 是哪个名字 | 先在「能力目录 → Skill」里停用那个 Skill，再回来安装；不想动它就别装这个包 |
| 包里的 Worker 显示「已定制」，升级审阅里列出「可操作的系统」「模型」有改动 | 有人在「能力目录 → Worker」里改过这个 Worker（例如绑定了系统或指定了模型）；包里的 Worker 文件从不带这两项 | 升级会按包里的内容发布新的一版，绑定的系统和指定的模型不会保留——审阅时看清再装，装完需要的话在「Worker」页重新绑定（让升级保留工作区自己的绑定排在 P1-E） |
| 撤销一次安装后，Skill / Worker 回到了上一版，但版本记录里还有新的那一版 | 撤销把这次安装发布的那一版标成「已弃用」，不删除；首次安装的没有上一版，撤销后就不再有已发布的版本 | 预期行为；弃用的那一版不会再被挂载或调用 |
| 装完提示「没有通过」，安装记录里 docker「已接入但没有一个能连通」 | 装好了，但核验时这个系统的门健康检查不通（门停了、网络断了、凭据过期）；核验不阻止安装，也不会自动撤销 | 先修好那扇门（`host-gatekeepers.md`）（控制台「系统与授权」里看它的健康），再在安装记录里点「再核验一次」 |
| 「核验」返回 429 `change_verification_cooldown` | 同一条安装记录 60 秒内只能核验一次（每次都会探测门的健康），`details.retryAfterSeconds` 是还要等几秒 | 等一会儿再点；控制台按钮在冷却期间自己变灰 |
| 「核验」返回 409 `change_segment_superseded` | 同一个能力包之后又装过一次，现在生效的是后来那条记录（`details.supersededBy`） | 核验后来那一条；旧记录的核验结果保留着，只是不再更新 |
| 平台代装的默认模块那条记录一直是「已应用」 | 新建工作区时代装的默认模块不自动核验（建工作区的事务里不对外探测） | 需要时 owner 在安装记录里点「核验」 |

### 14.5 包里的 Skill 与 Worker（S11 P1-D）

```text
packs/<pack>/<version>/
  pack.yaml                # components.skills: [docker-triage]，components.workers: [ops-runner]
  skills/docker-triage.md  # 文件名 = Skill 名
  workers/ops-runner.yaml  # 文件名 = Worker 名
```

**Skill 文件**（`skills/<name>.md`）：开头一段 `---` 包起来的 YAML，之后是正文（Markdown，开头的空行不算正文）。

```markdown
---
name: docker-triage            # 必须等于文件名
description: 一句话说明它教什么（控制台显示，写给工作区所有者）
applicable:                    # 可选：适用的对象类型，写法同「能力目录 → Skill」
  objectTypes: [Container, ComposeProject]
---
# 正文：挂载它的 Worker 会读到全文
```

**Worker 文件**（`workers/<name>.yaml`）：WorkerDefinition 的字段，`description`、`systemPrompt`（必填）、`skills`、
`capabilities`、`egressDeny`，以及 `systems`（它要操作哪类系统，见 §14.8）。不能写 `name`（文件名就是名字）、`kind`（只能是 `worker`）、`gates` 和 `model`——
它具体能操作哪几扇门、跑哪个模型是工作区自己的设置，包不带：门在安装时由工作区选（§14.8）。`skills` 只能挂这个包同一版本里的 Skill；`capabilities`
不写就是平台默认（查询台账、只读查看已接入的系统、提出建议，不能执行需要审批的操作），写了也不能超出 Worker 的上限。
Skill 和 Worker 文件里都不能有像凭据的内容（token、密钥、`export API_TOKEN=…` 之类），加载时一律拒绝。

**它们怎么装、怎么撤**：每个 Skill / Worker 在每个工作区里有一个由包名和名字推出来的固定 id，所以升级是给同一个
Skill / Worker 发布新的一版，不会冒出同名的第二个。装上的每一项都要审阅：新增一个 Skill / Worker，Skill 的名称、
说明或正文有改动，Worker 的提示词或模型有改动、能操作的门、挂载的 Skill 或能力范围变多、禁止访问的地址变少，都算改变权限边界，
要逐项勾选（Skill 的适用范围、Worker 的说明有改动不算）。撤销一次安装，就把这次发布的那一版标成「已弃用」；之后
又有人发布了更新的一版，这一项就不撤销（「之后又被改过」，先撤销后来的那条记录）。

`packs/ops-base`（v1；v2 内容相同，只多写明要用到 docker，见 §14.6；v3 的 Worker 写明它操作 docker，见 §14.8）是第一个这样的包：一个排查 Docker 容器的 Skill `docker-triage`，和挂着它的通用运维
Worker `ops-runner`（提示词与 `ontology/ops-runner.yaml` 模板一致）。它不装本体，所以不是模块；它的 Worker
自己不改动任何系统，要做的变更由调用它的助手走审批。

本机校验同 §14.1 第 3 步（`registry.test.ts` 加载真实的 `packs/`，含所有 Skill / Worker 文件）。

### 14.6 要用到的系统与安装记录核验（S11 P1-E）

清单里可以写这一版要用到的系统（连接器名，和「系统与授权」里门的连接器一致，不重复；`http` / `mcp` / `cli` / `ssh` 这类只说明调用方式的通用连接器不能写）：

```yaml
requires:
  connectors:
    - docker
```

包只**检查**这些系统接好了没有，不会去接它们（门是平台部署的代码组件）。能力包详情「要用到的系统」和安装审阅框
逐个显示它在这个工作区的状态（`list_packs` / `preview_pack_install` 的 `requirements`，只读目录，不对外探测）：

| 状态 | 控制台 | 含义 | 谁来做 |
|---|---|---|---|
| `connected` | 已接入 | 工作区有一扇这个连接器的门，平台没有停用它；列出这些门的名字 | — |
| `can_enable` | 待启用 | 平台提供了启用着的实例，工作区还没接；列出这些实例（`offered`） | owner 在能力包详情或审阅框里就地点「启用」（和「系统与授权」的启用是同一个确认框），启用后状态当场刷新 |
| `needs_platform` | 平台未提供 | 没有这个连接器、它被停用，或所有实例都关着 | 平台管理员先接入（`host-gatekeepers.md` §5 / §14）；控制台给平台管理员一个去「集成」页的链接，其他人看到「请平台管理员接入」 |

工作区自己只能接 `http` / `mcp` / `cli` / `ssh` 这类通用连接器，而它们不能写进 `requires.connectors`，所以没有
「工作区自行接入」这一档（P1-E 时的 `can_connect` 从未发版，P1-E2 删掉了）。

**不阻止安装**：没接好也能装，审阅框会说明；装完会马上核验一次。

**核验**（`verify_change_segment`，只有 owner 本人——服务账号的 key 返回 403 `forbidden`；控制台「安装记录」每条记录底部「核验」/「再核验一次」）检查四件事，
都满足才算通过，记录变成「已核验」，否则「核验未通过」：
1. 这次写入的每一项都还在生效（没被后来的改动替换、没被撤销）；
2. 记录对应的能力包版本还在这个部署里（找不到就不知道它要哪些系统，判不通过）；
3. 每个要用到的系统都是 `connected`，且至少一扇门健康检查通过——探测走门已有的健康检查（和「系统与授权」
   详情里看健康是同一个请求），不执行任何 Operation，不新增带凭据的调用路径。
4. 这一版依赖的能力包（§14.9）都还装着，版本够新；之后被撤销、换成了低版本或被定制，就判不通过。

每次核验写一条审计 `change_segment.verify`（`trigger: manual` 或 `system`）。**装完自动核验**用安装人的身份，
在安装事务提交之后单独跑，审计里 `trigger: system`；这一步失败只记日志，安装照样成功，控制台提示「装完没能核验」，
owner 之后手动核验即可。同一条记录 60 秒内只能核验一次（429），已撤销的、被同一个包后来的安装取代的记录不能核验（409）。

**ops-base v2 与已装 v1 的工作区**：v2 的组成部分和 v1 完全相同，按哈希判定，已装 v1 内容的工作区直接显示
「已是最新（v2）」，不会出现升级；它们 v1 那条安装记录核验时按 v1 的清单算（v1 没写要用到的系统）。v3 的
Worker 多了 `systems`，内容变了，已装 v1 / v2 的工作区会看到升级；装 v3 产生的记录核验时就会把 docker 算进去。

### 14.7 Operation 改动项（S11 P1-E）

安装记录里的一项也可以是某扇门上一个 **Operation 的审批设置**（`operation_version`）：只改已发布 Operation 的
治理字段——说明、影响级（`blast_radius`）、是否可自动批准、是否等审批结果、读取 / 写入的资源；门自己的定义
（调用方式、参数、ssh 的影响级等进门定义摘要的字段）一律不能改，有未发布的修订草稿时也不能改。往收紧方向改
不用确认；改为可自动批准、不再等审批结果、影响级调低、读取或写入的资源变多，都算改变权限边界，要逐项勾选。
撤销把上一版的审批设置作为新的一版重新发布（不是重新启用旧版本）；之后又有人改过这个 Operation，就先撤销后来的那条。
在「动作」页原地改过说明（或平台刷新过治理字段）的，这一项也算「之后被改过」，但不属于任何一条安装记录，这里不再撤销——
撤销会把那次修改盖掉。改说明和撤销同时发生时，改说明会等撤销完成，再落到撤销发布的那一版上，不会写到已退役的版本。

目前还没有能力包带 Operation（清单里没有这类组成部分）；这一项先在改动计划内核和控制台「安装记录」里就位，
控制台按「是否可自动批准：否 → 是」这样逐个字段显示改了什么。

### 14.8 Worker 接入的系统（S11 P1-E2）

包里的 Worker 可以写明它要操作哪类系统，写连接器名，每个都必须在这一版的 `requires.connectors` 里：

```yaml
# workers/ops-runner.yaml
systems:
  - docker
```

它只说「哪类」，不说「哪扇门」：具体的门是工作区的，安装时选。

**安装时绑定**：Worker 还没有门时（新装，或以前装的时候这类系统还没接好），安装把它绑到工作区里这几类系统
**已接入**的门上。审阅框里这一项逐个列出这些门的名字，默认全选，可以逐个取消（`preview_pack_install` /
`install_pack` 的 `workerGates`：`{"<Worker 名>": ["<门 id>", …]}`，不传就是全选；传了不在候选里的门，400
`invalid_params`）。绑定门让 Worker 能操作的系统变多，算改变权限边界，这一项要单独勾选。选择计入审阅的摘要：
审阅之后又有门接入或被停用，安装返回 409 `change_plan_changed`，重新审阅即可。全部取消也会记下来：这个 Worker
发一版 `gates: []`，不算改变权限边界，之后不再提示「把 Worker 接上系统」（`list_packs` 里它的 `gatesKept` 为真），
能力包详情写「不接任何系统」；要接，在「Worker」页给它选门。安装记录里 Worker 那一项写「接上的系统：…」（以及之前
接的是哪些），撤销确认框写明撤销后它不能再操作哪些系统。

**还没接好的系统**：没有已接入的门，这一项写明「这次不接入任何系统」，照样能装。之后在需求那里把门启用了，
能力包详情的按钮会变成「把 Worker 接上系统」（`list_packs` 里这个 Worker 的 `bindable`）；再装一次就接上，
包仍是「已是最新」，只给这个 Worker 发一版带门的新版本。

**工作区自己的设置不被覆盖**：门和模型属于工作区（`gates` / `model`）。Worker 已经有门、或工作区给它设过
模型时，安装和升级原样保留，审阅框写「沿用工作区为它选的 …」「沿用工作区设置的 …」；包状态比较时不看这两项，
所以在「Worker」页改了门或模型，不会让包变成「已定制」。

**能看出来自哪个包**：Skill 和 Worker 的详情里写「来自能力包 ops-base v3」（链接到能力包页）；内容在包之外
改过的，写明它对不上包的任何一个版本。Worker 只在它的发布版那一行显示。

**刷新**：在能力包页装完，或在「安装记录」撤销之后，能力目录顶部的就绪提示（「能不能跑」卡片）马上重新读取，不用刷新页面。

### 14.9 依赖的能力包与 knowledge 包（S11 P1-F）

一个包可以建立在别的包之上，在清单里写明依赖哪个包、至少哪一版：

```yaml
requires:
  connectors:
    - ragflow
  packs:
    - name: ops-assets
      minVersion: 2
```

加载时检查（违反任何一条，整个 `packs/` 拒绝加载，`registry.test.ts` 会先抓住）：依赖的包这个部署里有、而且有
`minVersion` 那一版；不能依赖自己，不能重复写同一个包，包之间不能绕成环。模块（只含一个同名本体组件的包，见 §14 开头）
不能声明依赖：`install_module` 和新工作区的默认模块不做依赖检查，声明了依赖的模块会让模块列表读取失败
（`modules.test.ts` 会先抓住）。被依赖的可以是模块，比如 knowledge 依赖的 ops-assets。

**满足**：工作区装的那一版 ≥ `minVersion`（可升级也算，只要已装的版本够）。未安装、版本不够、已定制都不算满足。

**和要用到的系统不同，安装要等依赖**：没满足时 `install_pack` 返回 409 `pack_dependency_unmet`（`details.unmet`
逐个列出），什么也不写；`preview_pack_install` 照常回答，`pack.dependencies` 写明每个依赖的状态。控制台：

- 能力包详情「依赖的能力包」一节：每个依赖一行，写版本要求、现在的状态和「已满足 / 还没满足」；没满足的，owner
  就地点「安装 vN…」（和那个包自己页面上是同一个审阅框），装完各自留一条安装记录，这一行当场变成「已满足」，
  并提示「现在可以安装 …了」；
- 安装审阅框：列出还差哪些依赖，确认按钮不可用，「还差：先装好 ops-assets（v2 或更高）」；
- 版本列表里每一版写「依赖的能力包：ops-assets v2 或更高」；
- 审阅之后依赖被撤销或换了版本，安装返回 409，审阅框说明原因并重新读取。

**撤销或定制依赖**：撤销被依赖的包的安装记录、或之后定制了它，都不会被阻止，也不会连带撤销依赖它的包；依赖它的包
下次核验判不通过（§14.6 第 4 条）。

**knowledge v1**：检索已接入的 RAGFlow 知识库。

- 一个 Skill `kb-retrieval`：先用只读 Operation 找到相关知识库和文档，再检索，只用检索到的内容作答并注明出处。
- 一个 Worker `knowledge-researcher`：`systems: [ragflow]`，只用平台默认能力，所以只能做只读操作（列知识库
  `kb.list`、列文档 `kb.documents`、检索 `retrieve`）。解析文档 `document.parse` 是执行类，它调不了，需要时写进结果里，
  由调用它的助手发起操作请求。`document.parse` 在清单里声明不可自动批准、影响级 `medium`（与打包门相同）：已经解析过的
  文档再解析一次，会先删掉它现有的全部分块，包括手工添加或编辑过的，无法恢复，所以每次都要人批（理由见
  `gatekeepers/ragflow/README.md`）。从旧版本升级上来的部署，各工作区已部署的这个 Operation 要对齐一次才按新分类审批，
  见 `host-gatekeepers.md` §13「升级后收紧 document.parse」。
- 依赖 ops-assets v2：知识库和文档的对象类型 `KnowledgeBase` / `Document` 在那里定义。列知识库、列文档的结果按这两个
  类型写进图谱；检索的结果只回给 Worker，不进图谱。
- 要用到 ragflow：平台管理员按预设接入（`host-gatekeepers.md` §14.4，只填地址），或用打包门；工作区在能力包详情里就地启用。

端到端验收见 `packages/kernel/src/application/gateway/knowledge-pack.integration.test.ts`。这个测试用假的 RAGFlow
走完整条路径：按预设建门、工作区接入、先装 knowledge 被拒、装 ops-assets、装 knowledge 并核验通过，然后 Worker 检索，
RAGFlow 的 key 只由门发出。

### 14.10 本部署附加的能力包（S11 AA5d）

除了镜像里自带的 `packs/`，一个部署可以加自己的能力包：比如把一份已应用的管理员提案导出成包，或者组织自己写的包。
放在主机 `${NEXTTIME_DATA}/config/packs/<name>/<version>/`，内核经只读的 `config/` 挂载读 `/data/config/packs`
（compose 里 kernel 的 `EXTRA_PACKS_DIR`，`host-env-init.sh` 建好这个目录）。内核写不了这里
（`scripts/validate-compose.mjs` 守着），包只能由维护者放进来。

**格式**：和 §14、§14.5 完全一样（Pack Contract v1），只有一处不同：本体组成部分的 `domainPack` 从这个版本自己的
`ontology/` 目录读（`<name>/<version>/ontology/<domainPack>`），不从镜像的 `ontology/` 读，因为附加包没法往镜像里加文件。

```
config/packs/
  org-notes/
    1/
      pack.yaml
      ontology/org-notes.yaml
      skills/org-note-taking.md
      workers/org-note-worker.yaml
```

**放进去就生效，不用重启内核**：和自带包一样，每次调用都重新读。所以一定先解到同一个文件系统里的临时目录，再一次
`mv` 过去，内核就不会读到写了一半的目录（以 `.` 开头的目录不会被当成包）：

```
mkdir -p ${NEXTTIME_DATA}/config/packs && cd ${NEXTTIME_DATA}/config/packs
# 一条链：哪一步失败都不往下走；没有符号链接才 mv；内核以 uid 10001 读，所以要 chmod
mkdir .incoming \
  && tar --no-same-owner --no-same-permissions -xf /path/to/org-notes-1.tar -C .incoming \
  && test -z "$(find .incoming -type l)" \
  && chmod -R a+rX .incoming \
  && mv -T .incoming/org-notes ./org-notes \
  || { echo '没有放进去：.incoming 已经在、tar 失败、包里有符号链接，或目标已经在'; find .incoming -type l 2>/dev/null; }
# 已有的包加一个新版本时，把上面的 mv 换成：mv -T .incoming/org-notes/2 ./org-notes/2
rm -r .incoming
```

- `mkdir -p`：AA5d 之前装的主机原来没有 `config/packs/`；`apply-release.sh` 和 `host-env-init.sh` 都会建，这里再保底一次。
- 整段是一条 `&&` 链：tar 没解完（比如文件下载被截断）就停下，不会把解了一半的东西 `mv` 上线；`.incoming` 已经在（上次没收尾）时
  `mkdir` 停下，不会把上次的残留 `mv` 上线。失败之后最后的 `rm -r .incoming` 照样清掉它，改好再从头跑一遍。
- `--no-same-owner --no-same-permissions`：root 解 tar 默认保留包里的属主和权限；这里让文件归 root、只读给容器。
- `mv -T`：同名的目录已经在、里面有东西，就报错停下，不会把包嵌进那个目录里（变成 `org-notes/org-notes`）。
- 符号链接：包里的文件必须是它自己的。有链接时那一段只打印链接，不会 `chmod` 和 `mv`；最后的 `rm -r` 把解开的东西清掉。内核也不读：附加包里的文件是链接或在链接下面，这个包整个丢掉（原因写「symbolic link」），因为链接会把内核能读到的别的文件（比如 `/run/secrets/` 下的）带进包里。

**附加包有毛病，只丢它自己**：自带包有一条规则不过，整个注册表照旧拒绝加载（那是部署本身的 bug）；附加包不一样，
违反任何一条，只把这个包丢掉，其余照常列出、安装、核验、提案和新建工作区。会被丢掉的情况：

- 它自己的规则：包名、版本目录（从 1 连续）、清单、Skill / Worker 文件、域包文件、疑似凭证（Skill、Worker 和域包文件都查），同 §14、§14.5；文件是符号链接或在链接下面；
- 和自带包同名，或者带了自带包已有的组成部分（本体族、Skill 名、Worker 名）；
- 和另一个附加包带了同一个组成部分：**两个都丢**，因为分不清哪个才是想要的；
- 依赖的包不在（或版本不够），或者附加包之间互相依赖绕成环；依赖了被丢掉的包的，也一起丢掉。

自带包永远不会依赖附加包。被丢掉的包和原因在两处能看到：平台面的 `extra_packs_status`（控制台入口在 AA5d-3 加；文件按它在
`config/packs/` 下的路径写，疑似凭证的值打码），和内核日志里每个原因一行 `{"event":"extra_pack_skipped", ...}`
（每个进程每个原因只记一次）。改好文件后不用做别的，下次调用就会重新读。

**附加包永远不是模块**：不出现在平台「模块」页，不能设成默认模块，工作区里只在「能力包」里出现（没装时在「可安装」），
`list_packs` 里 `source: "extra"`（自带的是 `"builtin"`）。安装、审阅、安装记录、撤销、核验和自带包完全一样。

**版本规矩和自带包一样**：已经放进去的版本不要改，要改内容就加一个新版本目录（§14.1）。改了已有版本的文件，
装着这个版本的工作区会立刻变成「已定制」，之前的安装记录再核验也会不通过。

**撤掉一个附加包**：把它的目录移出 `config/packs/`。之后它不再出现在能力包列表里，也不能再装；已经装进工作区的内容
留着，安装记录照样能在「安装记录」里撤销，只是再核验会因为「这个部署里已经没有这个版本」而不通过。要恢复，把目录移回来。

**备份**：`config/packs/` 在 `config/` 里，跟着备份走（`backup-restore.md`）。

### 14.11 把管理员提案导出成能力包（S11 AA5d-2）

管理员智能体在试验工作区里摸索出来的本体族、Skill 和 Worker，经提案应用到一个工作区并验证通过之后，平台管理员可以把那一段导出成
能力包，放进 §14.10 的附加包目录，别的工作区就能像装其他包一样装。

- 能力：平台面的 `export_admin_proposal_pack`（`segmentId`、`summary`，可选 `notes`）。控制台入口在「平台 → 管理员提案」里这一段的「导出成能力包」（AA5d-3），
  下载的文件名是 `<包名>-<版本>.tar`（比如 `org-notes-1.tar`），里面是 `<包名>/<版本>/…`，按 §14.10 解进 `config/packs/`。
- 包名就是提案的来源名（`sourceName`），版本是 1。提案应用时，新的 Skill 和 Worker 族就是按来源名派生 id 的，所以导出的包和应用过的
  工作区里的是同一批 id：放进去以后，那个工作区的「能力包」里它直接是「已是最新」，不用再装。
- 带什么：本体族、Skill、Worker，内容就是这一段应用时的内容。Worker 不带门和模型（它们属于工作区），带它在提案里列的 `systems`；
  清单的 `requires.connectors` 就是这些系统。Operation 改动不带，结果的 `omitted` 列出来：装到别处，那些门保持各自的设置。
- 前提：这一段已应用，并且它应用的东西在那个工作区里按最近一次验证仍然通过。平台只读这一个是或否
  （governance 0039 的 `admin_proposal_segment_verified`），读不到那个工作区的其他东西。
- 导出什么都不写（只有它自己的审计行）；同一段、同样的 `summary` 和 `notes`，每次给出一样的文件和摘要。
- 交出来之前，内核用读附加包的同一个加载器把这些文件读一遍，每个组成部分的摘要都要和应用时的一致。

拒绝时返回 409 `admin_proposal_pack_not_exportable`，`details.problems` 列出每一条（`code`、`path`、`message`；疑似凭证只给位置，不给值）：

| code | 意思 |
|---|---|
| `segment_not_applied` | 这一段还没应用，或者已经撤销 |
| `not_verified` | 应用的东西在那个工作区里最近一次验证没通过（比如后来又改了）；所有者重新验证通过后再导 |
| `suspected_credentials` | 内容、`summary` 或 `notes` 里有疑似凭证 |
| `component_name_invalid` | Skill 或 Worker 的名字不能做包的组成部分（比如以数字开头） |
| `worker_skill_outside` | Worker 挂的 Skill 不在这一段里 |
| `component_owned` | 改的是本部署某个包已有的组成部分 |
| `pack_name_taken` | 本部署已有同名、内容不同的包（同一来源名、内容不同的另一次导出也算，同一份提案换了 `summary` 或 `notes` 再导出也是）。要换掉上次导出的那份：把同名目录移出 `config/packs/`，模块页点「重新读取」，再导出；已经有工作区装了它的，别换掉版本 1，按 §14.1 加一个新版本 |
| `no_components` | 这一段只有 Operation 改动 |
| `not_a_valid_pack` | 读回来被加载器拒绝，或者和应用时的内容对不上 |

`segmentId` 不是一个工作区部分（不存在，或是平台部分）就是 404 `admin_proposal_segment_not_found`。

**放进附加包目录**：结果的 `files` 每一项是相对 `config/packs/` 的路径和内容。从控制台导出时下载的就是打好的 tar，直接按 §14.10
放进去；不经控制台时，把整个响应存成 `export.json`，写成目录、打包，再按 §14.10 放进去。这一段要 `jq`，主机上不一定有，可以在装了 `jq` 的机器上做完，再把 tar 拷过去：

```
cap export_admin_proposal_pack '{"segmentId":"<segmentId>","summary":"<一句简介>"}' > export.json
mkdir export && cd export
# 响应是 {"ok":true,"result":{…}}；只存了 result 的，把 .result.files[] 换成 .files[]
jq -c '.result.files[]' ../export.json | while read -r f; do
  p=$(printf '%s' "$f" | jq -r .path)
  # 只写相对 config/packs/ 的路径：绝对路径、带 .. 的、空的都停下
  case "$p" in '' | /* | *..*) echo "路径不对，停下：$p"; exit 1 ;; esac
  mkdir -p "$(dirname "$p")" && printf '%s' "$f" | jq -j .content > "$p" || exit 1
done && tar -cf ../<sourceName>-1.tar <sourceName>
```

**已知限制**：

- 只导出版本 1，一个来源名一个包。同一来源名的另一份提案应用后再导出，内容不同就是 `pack_name_taken`；要出新版本，按 §14.1 手工加版本目录。
- 提案改的是目标工作区里原本就有的同名族（不是按来源名派生的那个 id）时，导出的包仍用派生 id：那个工作区里它读作「未安装」，
  别的工作区照常装。
- 看的是最近一次验证的结果：验证之后工作区里又被改过、还没重新验证的，照样能导出；导出的内容始终是这一段应用时的内容。

## 15. 平台默认入口模型（P-D 剩余 E5）

`docs/development-tasks.md` §5d S7-E 决定 E5；`docs/platform-admin-design.md` §6.2。`set_platform_default_model`
（`scope:'platform'`，仅管理员）设置 `platform_settings.defaultEntryModel`——`<provider>/<id>` 或 `null`
（用 pi 自己的默认值）；值必须在 `list_platform_models` 的目录里，否则 409 `unknown_model`（与
`create_workspace`/`update_workspace` 校验入口模型用的同一个码）。控制台在「模型与供应商」页
（`#/platform/models`，不在「平台设置」页——那里只留了一句指回这里的提示，避免同一个设置两个入口）。

**与 `update_platform_settings` 的关系**：`defaultEntryModel` 特意**不在**那个通用 patch 的参数里——和 E1
的 `activeRuntimeImage` 一样，只能经专门的、会做目录校验的能力写，通用 patch 传这个字段会被 zod
`.strict()` 拒成 400 `invalid_params`。

**生效范围**：只影响*之后* `create_workspace` 在调用时没有显式传 `entryModel` 的情形——显式值总是优先；
平台首次启动时自举的默认工作区（`ensureDefaultWorkspace`）同样读这个设置。已存在的工作区不受影响（改它们
的入口模型用 `update_workspace`）。

```bash
cap set_platform_default_model '{"model":"anthropic/claude-sonnet-5"}'   # 目录里必须有这个 id，否则 409 unknown_model
cap set_platform_default_model '{"model":null}'                          # 清回 pi 自己的默认值
cap get_platform_settings | jq '.defaultEntryModel'
```

## 16. 版本感知：`channel.json` 与 `update-feed`（S10 U1，遗留 125）

**CI 侧**：每次发版的镜像发布成功后，`release-please.yml` 调 `.github/workflows/release-channel.yml`
重算 ReleaseChannel 记录（最近 20 个发版各自内置的 pi、新增迁移、是否 breaking，加上游最新 pi 与漂移检查结论），
上传到滚动的 `channel` 预发布（`…/releases/download/channel/channel.json`）；`pi-drift.yml` 每晚也调一次（只换 pi 半边）。
`channel` 不是发版，永远不要从它安装；它的 tag 打在仓库根提交上，主机 `git describe --tags` 不受影响。

**首次**：本节第一次合入后，到 Actions → "release channel" → Run workflow 手动跑一次（或等当晚的 pi-drift），
`channel` 预发布才会出现；之前主机上的 `update-feed` 取不到文件，控制台显示"版本信息缺失"，不影响其它功能。

**主机侧**：`update-feed` 是常驻服务（curl 镜像钉 digest、uid 10002、只读根、无凭证、独占网络），每 24 小时把
`channel.json` 取到 `${NEXTTIME_DATA}/config/update-feed/`（失败保留上一份、1 小时后重试）；内核只读该文件，自己不出网。
**目录**：`update-feed` 写 `${NEXTTIME_DATA}/config/update-feed/`（10002:10002 0755）。按 `docs/runbooks/release.md` §3 的唯一
入口应用（跑**目标 tag 自己的** `apply-release.sh`）时，v0.43.0 起的脚本在切 tag 之前补建它（`STEP update-feed-dir`），
之后每次 apply 都重设属主，不需要额外步骤。只有绕开 §3、直接跑检出里旧版的 `scripts/apply-release.sh`（不推荐）时，
v0.42.0 及更早的脚本不会建它，要先在检出根目录补建：

```bash
sudo mkdir -p "$NEXTTIME_DATA/config/update-feed" && sudo chown 10002:10002 "$NEXTTIME_DATA/config/update-feed" && sudo chmod 755 "$NEXTTIME_DATA/config/update-feed"
# 或跑新版本的 host-env-init.sh（幂等；X.Y.Z 换成要应用的版本）：
git fetch -q origin --tags && git show vX.Y.Z:scripts/host-env-init.sh | sudo NEXTTIME_DATA="$NEXTTIME_DATA" sh -s
```

漏了这一步也不致命：Docker 会把目录建成 root 属主，`update-feed` 写不进去，「版本信息」显示"缺失"；补上面的命令后
`docker compose restart update-feed` 即可，下一次按 §3 入口 apply 也会自愈。

应用后核对：`docker compose logs --tail 20 update-feed` 有 `downloaded channel.json`；控制台运行状态页「版本信息」为"正常"。
它停了或 GitHub 不通，48 小时后「版本信息」变"陈旧"，提醒指向主机上的 update-feed 日志；下载正常但 CI 超过 72 小时没再写记录（pi drift / release channel 工作流停了）也是"陈旧"，提醒指向 GitHub Actions；记录格式不对或超过 64 KiB 是"异常"。它只影响升级提醒，不影响任何其它功能。
控制台只提醒、给出准确命令（release.md §3：维护窗口前取出目标 tag 自己的 `apply-release.sh` 到 `/tmp` 并 `--prefetch vX.Y.Z`，窗口内 `sh /tmp/apply-release-vX.Y.Z.sh --pull vX.Y.Z`），从不自己升级。`UPDATE_FEED_URL` 只在用 fork
时才在 `.env` 覆盖，且必须是该 fork 的 GitHub release 下载地址（`https://github.com/<owner>/<repo>/releases/download/…`）；
compose 把同一个值也交给内核，内核只认链接指向这个仓库（`owner/repo`，不分大小写）的记录，指向别处的整份记录判"异常"；
地址不是 GitHub release 下载地址（包括任何镜像源）时，每份记录都判"异常"。记录只带最近 20 个发版：主机版本早于其中最旧
那一版的前一版时，提醒会标"迁移列表不完整"（`apply-release.sh` 仍会把迁移全部跑完）。

**回滚**：`docker compose stop update-feed`（或回退到上一版，compose 里不再有它，`docker compose up -d --remove-orphans`）；
目录与文件留着无害。无 schema 变化。

## 17. 附件解析服务（C-005 AT4，`attachment-parser`）

把对话里的 `.docx`、`.xlsx`、PDF 读成文字的服务（设计 `docs/attachment-parser-design-2026-12-11.md`）。它没有网络
（`network_mode: none`）、没有凭据、根文件系统只读，内核经一个 Unix socket 找它；每个文件起一个子进程，答完把容器里除父进程以外的
一切杀掉。只有平台设置里「对话附件」与「允许对话里的文档、表格和 PDF 文件」两项都开着时，这三类文件才收（默认都关）。

**不要 `docker exec` 进这个容器。** 进去的那个进程活不过下一个请求的清理，父进程发现容器里多了别的东西就打一行
`{"service":"attachment-parser","event":"container_tainted"}` 退出、由 Docker 重启（设计 6.4）。排查只用日志、`docker inspect`、`docker stats`。

### 17.1 平时看哪里

- 控制台「运行状态」：「服务健康」里 `attachment-parser` 一项是内核最近一次探测（`ok` / `down`；内核刚起、还没探测时是 `unknown`）；
  「附件处理」一栏是还在等着读的附件个数与最早那个的上传时间（所有工作区合计，不含任何文件的信息）。
- 主机上（只读）：
  ```bash
  docker compose ps attachment-parser                     # running
  id=$(docker compose ps -q attachment-parser)
  docker inspect -f '{{.HostConfig.NetworkMode}} {{.HostConfig.Runtime}} {{.RestartCount}}' "$id"   # none、守护进程的默认运行时、重启次数
  docker stats --no-stream --format '{{.PIDs}}' "$id"     # 线程数，限值 64（pids_limit）
  docker compose logs --tail 50 attachment-parser         # 只有 listening / container_tainted 这类事件名，没有文件内容
  ```
- 重启次数隔几分钟读两次不变是正常的。一直在涨说明有东西反复让它退出：日志里是 `container_tainted` 时，是有进程进了容器
  （有人 exec、或某类文件让子进程逃过了清理）；没有这一行、容器却一再重启时，多半是内存（`mem_limit 1g`）被打满。

### 17.2 它够不着时（`down`，或容器不在跑）

用户这边会看到什么：文档、表格和 PDF **照常收下**，留在「读取中」等它恢复；内核每分钟扫一次，恢复后自己接着读。上传后半小时还没读到的
记为没读成（`parse_failed`，原因 `unavailable`），用户可以重传。已经读好的附件照常能读、能移除——它们的文字早已在数据库里，读它们不经过解析服务。
图片和纯文本不经过它，不受影响。

处置：

1. `docker compose ps attachment-parser` 与 `docker compose logs --tail 50 attachment-parser`。没在跑就 `docker compose up -d attachment-parser`；
   内核不 `depends_on` 它，它起不来不影响内核。
2. 在跑、控制台却是 `down`：看日志最后有没有 `listening`。socket 在一个 tmpfs 命名卷上（`attachment-parser-socket`），
   `docker compose up -d --force-recreate attachment-parser` 会重建它；内核下一次探测（至多 30 秒）就会恢复 `ok`。
3. 一再重启、「附件处理」的个数不降：多半是某一类文件反复把它弄倒。先按 17.3 关掉文档开关止血（已收下还没读的不再交给它），
   再把现象（重启次数、日志里的事件名、`docker stats` 的内存与线程数）报给维护者。一个文件最多交出 2 次，第三次直接记为没读成（`damaged`），
   所以同一个文件不会无限地弄倒它。

### 17.3 解析库出安全公告时

涉及的是它用的库（`pdfjs-dist`、`yauzl`、`saxes`，版本钉死，进 `pnpm audit`）或它的基础镜像。处置不用上主机改任何东西：

1. 平台管理员在控制台「平台设置」→「对话附件」取消勾选「允许对话里的文档、表格和 PDF 文件」并保存。
   新的上传立刻被拒（415，原因 `turned_off`）；已收下还没读的不再交给解析服务（上传半小时后以 `unavailable` 失败，可以重传）；
   已经就绪的附件照常可读（它们的文本早已在库里，读它们不经过解析服务）。
2. 升级库、发版，按 `docs/runbooks/release.md` §3 应用到主机。
3. 再勾选打开。

关着期间解析服务照常在跑、没有文件可读，不需要停它。

### 17.4 回滚

先关开关（17.3 第 1 步），再回退代码。旧版本的 compose 不认识这个服务：回退**之前**，在新版本的检出里
`docker compose rm -sf attachment-parser` 把它去掉（否则它作为孤儿容器留着，没有网络、没有数据，无害）。命名卷
`attachment-parser-socket` 也会留下，同样无害，要删就 `docker volume rm`（卷名带 compose 项目名前缀，用 `docker volume ls` 查）。
它的迁移（`attachment_units` 表）留着无害。

### 17.5 验证

`scripts/accept_s2.sh` 的 fake 路径每次都只读地核对这个容器（`doc-parser`：在跑、没有网络、默认运行时、限值、只读根），
平台开着文档、或设了 `ACCEPT_ATTACHMENTS=1` 时再传一个两页的 PDF，核对解析、按页读、随消息交出、关开关后拒收而已读的照常可读
（`doc-*`，见 `docs/runbooks/host-accept-s2.md`）。staging 预演设了 `ACCEPT_ATTACHMENTS=1`，从主机当前版本升到新版本后跑一遍，
就是设计第 11 节要的升级演练（新服务起来、内核的探测通过、解析一个文件成功、读一次线程数）。
