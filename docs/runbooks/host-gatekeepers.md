# Runbook：host-gatekeepers（`docker` / `ragflow` 门实例主机验收）

对应任务：development-tasks.md § S2.5（`gatekeepers/docker`、`gatekeepers/ragflow` 两个预置门实例
+ `docker-compose.yml` 的 `gatekeeper-docker`/`gatekeeper-ragflow` 服务）。占位符取值见
`docs/private/`（不入库）。新增一个本仓库还没有的接入包（第三方系统），走通用步骤，见
`docs/runbooks/add-gatekeeper.md`。

前置：E1–E4（数据目录已建、`.env` 已生成、Postgres 已起）；`scripts/host-bootstrap.sh` /
`scripts/host-env-init.sh` 已跑过且是**这次 S2.5 改动之后的版本**（新增了
`${NEXTTIME_DATA}/gatekeepers/{docker,ragflow}` 目录与 `secrets/gatekeeper-ragflow.env` 的新占位
变量名 `RAGFLOW_BASE_URL`/`GATE_CREDENTIAL_RAGFLOW_API_KEY`——如果这台主机是用旧版本的脚本初始化
的，重新跑一次这两个脚本，幂等，不会破坏已有数据）；`kernel` 容器已起且能连 Postgres（S2.4 已合
并——`packages/gatekeeper-base` 与 kernel 侧 `governance/gatekeepers`/`adapters/gatekeeper-client`
就位）；`scripts/gen-handle-keys.sh` 跑过且是 **fix/gate-protocol-hardening 之后的版本**（额外生成
`${NEXTTIME_DATA}/secrets/gate.token`）——如果这台主机在此之前跑过旧版本，重新跑一次同一个脚本
（幂等，只补 `gate.token`，不动已有的 `handle.key`/`internal.token`）。**`.env` 里的 `DOCKER_GID`
不再是 `gatekeeper-docker` 的前置条件**（fix/gate-docker-socket-proxy，见下方同名段落）——留着不
影响，删不删都行。

**fix/gate-docker-socket-proxy**：`gatekeeper-docker` 不再直接挂载 `/var/run/docker.sock`——
`docker-compose.yml` 新增了专用的第二个 `docker-socket-proxy-gate` 服务（独立的 `dockerapi-gate`
网络，与 `agent-host`/`worker-supervisor` 共用的 `docker-socket-proxy`/`dockerapi` 互不相通），
`gatekeeper-docker` 现在经 `DOCKER_HOST=tcp://docker-socket-proxy-gate:2375` 访问 Docker Engine
API；`group_add`/`DOCKER_GID` 已从这个服务的配置里去掉。`docker compose up` 里 `gatekeeper-docker`
现在 `depends_on: docker-socket-proxy-gate（service_healthy）`，正常 `docker compose up -d
gatekeeper-docker` 会自动先把代理带起来，不需要手动分两步——下面单独列出的顺序仅用于**从旧版本
（直连 socket）切换到这个版本**时验证切换本身生效，不是每次启动都要做的手动步骤：

```bash
cd <CODE_DIR>
git pull   # 或 git checkout 本 fix 分支
set -a; . ./.env; set +a

# 1. 先起新代理（即使不手动跑这一步，下一条命令的 depends_on 也会自动带起它）
docker compose up -d docker-socket-proxy-gate
docker compose ps docker-socket-proxy-gate   # 期望 healthy

# 2. 重新起 gatekeeper-docker（--force-recreate：确保用的是新镜像 + 新 compose 配置，不是复用旧容器）
docker compose up -d --force-recreate gatekeeper-docker

# 3. 验证：容器里已经没有 docker.sock 的挂载了
docker inspect gatekeeper-docker --format '{{json .Mounts}}' | grep -c docker.sock
# 期望：0（旧版本这里会输出 1，形如 [{"Type":"bind",...,"Source":"/var/run/docker.sock",...}]）

# 4. 验证：/gate/health 仍然 200（换了传输层，协议行为不变）——见 §3 的 curl 例子，这里先拿 token
GATE_TOKEN=$(cat "${NEXTTIME_DATA}/secrets/gate.token")
docker compose exec -T kernel node -e "
fetch('http://gatekeeper-docker:8083/gate/health', {headers:{authorization:'Bearer ${GATE_TOKEN}'}}).then(r=>r.text()).then(t=>console.log('docker:',t))
"
# 期望：{"ok":true,"result":{"status":"ok"}}
```

第 4 步之后再验证一次真实的 `container.restart` 生效：要么走 `scripts/accept_s2.sh`（S2.12 step 2/4
——step 2 是"聊天里说'重启测试容器' → entry agent → invoke_worker → 审批卡 → 执行"这条链路，step 4
是同一批验收里对 Worker 断言的 Fact 复核，见该脚本 `connections_step`/相关注释),要么直接走本
runbook §7 手工那一遍（对自建的 `nexttime-gate-test` 容器 `request_action(container.restart)` +
`approve` + 核对 `StartedAt` 变化）——两条路径验证的是同一件事：**门通过新代理也能真的重启容器**，
选哪条取决于这台主机上 accept-s2 fixture 是否已经起了。

**回滚**：`git revert` 这个 fix 的提交（或切回旧分支）后 `docker compose up -d
--force-recreate gatekeeper-docker`——旧版本的 compose 文件里 `gatekeeper-docker` 恢复直接挂载
`/var/run/docker.sock` + `group_add: ["${DOCKER_GID:-999}"]`，`.env` 的 `DOCKER_GID` 需要重新是本
机真实的 `docker` 组 gid（`stat -c '%g' /var/run/docker.sock`）；`docker-socket-proxy-gate` 容器可
以留着不管（`docker compose down docker-socket-proxy-gate` 清理，非必需——它不是 `gatekeeper-
docker` 以外任何服务的依赖）。

**fix/gate-protocol-hardening（P1-1）**：`/gate/*` 的每一个路由现在都要求
`Authorization: Bearer <token>`（`@nexttime/gatekeeper-base` 的 `gate-auth.ts`；缺失或错误的
token → 401 `{"ok":false,"error":{"code":"unauthorized","message":"unauthorized"}}`）。四个门服务
（`gatekeeper-docker`/`gatekeeper-ragflow`/`accept-s2-ssh-gate`/`accept-s2-http-gate`）都从
compose secret `gate_token`（`${NEXTTIME_DATA}/secrets/gate.token`）读取自己的校验副本，容器内默
认路径 `/run/secrets/gate_token`；本 runbook 从 §3 起所有直接打 `/gate/*` 的 `fetch()`/`curl` 例子
都要带这个头——本节起把它取到 shell 变量里：

```bash
GATE_TOKEN=$(cat "${NEXTTIME_DATA}/secrets/gate.token")
```

`kernel` 自己的 `HttpGatekeeperClient`（`enable_gate_instance`、`request_action` 等经内核治理路径
的调用）已经自动带这个头，不需要手动传——只有本 runbook 里**绕过内核、直接打门自己的协议端点**的
例子（§3 的 health/describe_operations 探活、§8 的幂等复核）需要手动加 `authorization` 头。

**不做**：不对现有业务容器 `execute`（`container.restart`/`compose.up`/`compose.down`）——§4 起、
§6 全程操作的是本 runbook 自己创建的测试容器 `nexttime-gate-test`，除它之外不要对任何其它容器跑
这几个 execute 类 Operation。

## 1. 目的

验证两件事：① `gatekeeper-docker`/`gatekeeper-ragflow` 两个镜像能构建、起服务、`/gate/health`
与 `/gate/describe_operations` 可达；② 两个门自注册进平台目录后，经目录路径（管理员启用实例 →
owner `enable_gate_instance`）接进工作区、导入并发布它的 Operation 清单，随后从 owner 的 human 通道
`request_action` 走一遍完整的 observe / execute（含审批）/ 幂等 apply 流程。不在目录里的门由工作区
自己接入（`request_connection` 卡片 → `create_connection` → `connect_gatekeeper`），见 §10。P0b 起
这两条是仅有的接入入口，背后是同一个落地函数；原来的 `bootstrap.js register-gatekeeper` 命令行路径
已移除，见 §5 开头一段。

不含：`gatekeeper-ragflow` 对一个真实 RAGFlow 实例的端到端验收（本机大概率没有可用的 RAGFlow 部署
——§7 只验证服务能起、清单能注册，不要求真实调用其 REST API 成功）。

## 2. 构建镜像

```bash
cd <CODE_DIR>
git fetch origin
git checkout task/s2-5-docker-ragflow-gates
docker compose build gatekeeper-docker gatekeeper-ragflow
docker image inspect nexttime-ai-gatekeeper-docker --format '{{.Id}}' 2>/dev/null || \
  docker compose images gatekeeper-docker   # 镜像名由 compose 项目前缀决定，用后一条确认实际 tag
```

## 3. 起两个门服务

```bash
cd <CODE_DIR>
set -a; . ./.env; set +a
docker compose up -d gatekeeper-docker gatekeeper-ragflow
docker compose ps gatekeeper-docker gatekeeper-ragflow
```

`gatekeeper-ragflow` 需要 `${NEXTTIME_DATA}/secrets/gatekeeper-ragflow.env` 里的 `RAGFLOW_BASE_URL`
与 `${NEXTTIME_DATA}/secrets/gatekeeper-ragflow/api_key` 里的 API key（R-24：0640、组 10001，经
`GATE_CREDENTIAL_RAGFLOW_API_KEY_FILE` 读取；旧的 env 变量 `GATE_CREDENTIAL_RAGFLOW_API_KEY` 仍兼容，带弃用告警）
才能真正连上一个 RAGFlow 实例——本机若没有可用的 RAGFlow 部署，容器仍会正常起（这两个值只在真正发起
HTTP 调用时才用到），`describe_
operations`/`health` 不需要它们生效。两个服务的 `/gate/*` 协议端口都只在 `control` 网络上暴露
（`gatekeeper-docker` 额外还在 `dockerapi-gate` 网络上，那是它和 `docker-socket-proxy-gate` 之间
的私有通道，不影响这一点——compose 都没有发布任何主机端口），从主机 `curl` 不到；用 `kernel` 容器
自带的 Node `fetch()`：

```bash
# GATE_TOKEN was set at the top of this runbook (§1 前置之后的 fix/gate-protocol-hardening 段落).
docker compose exec -T kernel node -e "
fetch('http://gatekeeper-docker:8083/gate/health', {headers:{authorization:'Bearer ${GATE_TOKEN}'}}).then(r=>r.text()).then(t=>console.log('docker:',t))
"
docker compose exec -T kernel node -e "
fetch('http://gatekeeper-docker:8083/gate/describe_operations', {headers:{authorization:'Bearer ${GATE_TOKEN}'}}).then(r=>r.text()).then(t=>console.log(t))
"
docker compose exec -T kernel node -e "
fetch('http://gatekeeper-ragflow:8083/gate/health', {headers:{authorization:'Bearer ${GATE_TOKEN}'}}).then(r=>r.text()).then(t=>console.log('ragflow:',t))
"
```

期望：两个 `/gate/health` 都 `{"ok":true,"result":{"status":"ok"}}`；`gatekeeper-docker` 的
`describe_operations` 列出 7 个 Operation（`containers.list container.inspect compose.ls
container.logs_tail container.restart compose.up compose.down`）。

## 4. 准备一个 workspace 与 owner（若已有 S1 验收留下的可复用）

```bash
cd <CODE_DIR>
docker compose exec -T kernel node dist/cli/bootstrap.js create-workspace \
  --name "s2-5-host-check" --owner "owner"
# 记下打印的 workspace / owner / key（key 仅这一次可见）：
#   workspace created: <workspace-uuid>
#   owner principal:   <owner-uuid>
#   ...
#   <owner-api-key>
```

```bash
WORKSPACE_ID=<workspace-uuid>
OWNER_ID=<owner-uuid>
OWNER_KEY=<owner-api-key>
```

## 5. 把 `docker` / `ragflow` 门接进工作区（平台目录路径）

**P0b 起只有一条落地路径**：Gatekeeper 只能经平台目录（`enable_gate_instance`）或工作区自己接入
（`create_connection`，§10）落地，两者走同一个落地函数，每个 Gatekeeper 都记着来源（目录实例或
工作区自接，后者平台可以在「集成 → 自己接入的门」里暂停）。原来的 `bootstrap.js register-gatekeeper`
子命令已移除：它绕过平台目录的规则，`--publish true` 还会不经逐条审阅、不留审计地整份发布（STATUS
遗留 123 L1-14）。现在跑它只会报用法错误并指向下面的目录路径。

打包门（`gatekeeper-docker` / `gatekeeper-ragflow`）在 §3 起服务后自己向内核登记进平台目录
（P-B1，`gate_instances`，状态 `discovered`，接入包首次登记时以 `platform_preset` 模式建好）：

1. **管理员**在控制台「集成 → 门实例」里核对 `gatekeeper-docker` 已公布的 Operation 并把它设为启用
   （`discovered` → `enabled`，`update_gate_instance`，只有平台管理员登录能做；本 runbook 不经 owner 的
   API key 做这一步）。
2. **owner** 在工作区「系统与授权 → 接入一个系统」里选中它点「启用」（控制台会先给出
   `preview_gate_instance_enable` 的预览再确认），或者直接调 capability。`enable_gate_instance` 注册 Gatekeeper、导入**并发布**它公布
   的 Operation，不需要再 `publish_manifest`。直接调时也要先预览：`enable_gate_instance` 必须带预览返回的
   `manifestDigest`（遗留 311），实例公布的清单在预览之后变了会 409 `manifest_changed`，重新预览再启用：

```bash
curl -s http://kernel:8080/api/cap/preview_gate_instance_enable \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"gateId":"gatekeeper-docker"}'
# {"ok":true,"result":{...,"manifestDigest":"<digest>",...}}
curl -s http://kernel:8080/api/cap/enable_gate_instance \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"gateId":"gatekeeper-docker","manifestDigest":"<digest>"}'
# {"ok":true,"result":{"gatekeeperId":"<gatekeeper-uuid>",...}}
```

```bash
GATEKEEPER_ID=<gatekeeper-uuid>
```

期望：`list_operations`（`{"gatekeeperId":"<gatekeeper-uuid>"}`）里 `containers.list`、
`container.inspect`、`compose.ls`、`container.logs_tail`、`container.restart`、`compose.up`、
`compose.down` 都是 `published`。实例还没公布任何 Operation（刚起服务、还没登记完）时启用会被拒，等
`/gate/health` 通后几秒再试。

**docker 门还要多一步（遗留 1153）**：管理员设定它可以改动哪些 compose 项目。在「集成 → 门实例」打开
`gatekeeper-docker`，在「编辑 → 可以改动的 compose 项目」勾选、保存（`update_gate_instance` 的
`changeScopeAllowed`，每次保存是整份名单，审计记下改前改后）。候选是门从 Docker 看到的项目，随登记心跳
更新，约一分钟一次。规则由门在每次 `container.restart`、`compose.up`、`compose.down` 的预览和执行前核对：

- 平台自己的 compose 项目永远不能改动，界面上不可勾选，写进参数也会被内核拒绝
  （`change_scope_platform_project`）。门按自己的容器认出这个项目，所以门容器要由平台的
  `docker-compose.yml` 启动，不要改它的 hostname；认不出时门什么都不改，控制台会说明。
- 不属于任何 compose 项目的容器（`docker run` 直接起的）不能改动。
- 没设过名单、名单为空、或门当时取不到名单，都是一个也不许改。没设过时控制台在平台概览、门实例列表和
  详情里提示。
- 读取不看这份名单：清单、详情（`containers.list`、`container.inspect`、`compose.ls`）和别的项目的日志照常读；平台自己服务的日志另有一份名单，见下一段。

被拒的请求以 `failed` 结束，失败原因是 `operation_refused: change_scope_<规则>: docker gate: …`，规则是
`list_unset`（没设过名单）、`not_listed`（不在名单上）、`platform_project`（平台自己的项目）、`no_project`
（不属于任何项目）、`platform_unknown`（认不出平台项目）、`list_unavailable`（取不到名单）之一。审批详情按规则
说明原因和该找谁，原文在审批历史和审计里。待审批时看不到会不会被拒。门后面的 `docker-socket-proxy-gate` 只放行门自己会发的
七种请求（列出、详情、读日志、重启、启动、停止、`_ping`，遗留 1164），但仍不分容器，所以能改哪些容器只由门的代码保证。

**哪些平台服务的日志可以读（遗留 1164）**：经门读东西不用逐人授权，启用了 `gatekeeper-docker` 的工作区里，除审计员外的成员都读得到，
而平台自己服务的日志不属于哪个工作区。所以 `container.logs_tail` 读平台自己 compose 项目里的容器时，只给平台管理员点了名的服务。
在「集成 → 门实例」打开 `gatekeeper-docker`，在「编辑 → 可以读日志的平台服务」勾选、保存（`update_gate_instance` 的 `logScopeAllowed`，
每次保存是整份名单，审计记下改前改后）。候选是门随登记心跳报上来的服务，约一分钟更新一次。

- **名单只有一份，对启用这个门的每个工作区都一样**：勾了一个服务，这些工作区的成员都读得到它的日志。
- 没设过、设成空、门当时取不到名单，都是一个也读不到。清单和详情不受影响，别的 compose 项目的日志一直读得到。
- `docker compose run` 起的一次性容器按不在名单上算，服务点了名也读不到它的日志。
- 取消勾选从下一次读取起生效；已经读出来的内容还在对话和调用记录里，收不回。
- 和改动名单互不影响：点了名只是能读日志，平台自己的项目仍然永远不能改动。

被拒时是 403 `operation_refused`，消息以 `log_scope_<规则>: ` 开头：`list_unset`（没设过名单）、`not_listed`（不在名单上，或是一次性容器）、
`list_unavailable`（取不到名单）、`platform_unknown`（门认不出平台项目，这时所有容器的日志都不给读）之一。控制台按规则说明原因和该找谁。

**控制台写着「这个门的版本还不按名单限制日志」**：门没有报这一项，平台服务的日志都读得到，这时也不能点名，只能从以前的名单里去掉。
多半是门还没换到和内核同一个版本：重建它，等一次心跳。门明明是新的，就看它的日志有没有这一行：

```bash
docker compose logs --since 5m gatekeeper-docker | grep 'sent once more without it'
```

有，说明内核没收这一项（行里有内核回的错误码和字段名）。内核也是新的时，门其实在按名单拦，只是控制台看不到，把这一行报给开发；
内核是旧版本时（只退回了内核），平台服务的日志一律读不到，门的健康和改动名单照常。

**docker 门前面的代理（遗留 1164）**：规则在 `deploy/docker-proxy-gate/haproxy.cfg.template`，旁边的 `requests.txt` 列出哪些该放行、
哪些不该。不要在主机上手改它或 compose。另外三个 docker 代理是同一个做法（遗留 1281），核对和看日志的办法也一样，不同的写在这一段末尾。

- **核对**（只读，`apply-release.sh` 第 7 步每次都跑）：在检出目录 `sh scripts/check-docker-proxies.sh`，四个代理各四行，共十六行，都是 `PASS` 才算对：
  代理健康；跑着的规则就是检出里的这份；从用它的容器里问，该通的通、该拒的拒；除了这两个试探，它没有拒绝过请求。
- **日志里平时不该有 403。** 代理每个请求记一行，被拒的那行状态是 403，带方法和路径：`docker compose logs docker-socket-proxy-gate | grep ' 403 '`。
  `GET /version?nexttime-proxy-check` 和 `GET /containers/nexttime-proxy-check/top` 是核对脚本自己发的。别的 403 都要查：不是规则少放了一条，就是门在发它不该发的请求。
- **门报错或显示连不上，又说不出原因**：先看上面那条命令。有 403，就是规则挡住了门要用的请求：退回上一个版本，或先停用 docker 门等修好的版本；
  门坏着的时候只是读不了也改不了，不会放宽什么。
- **规则文件换了但代理没重建**时它照样显示健康，核对脚本的 `rules` 一行会是 `FAIL`。按它后面给的命令单独重建代理：
  门的请求中断不到一秒，约六秒后显示健康（2027-01-01 在 Docker Engine 29.10.2 上量的）。
- **另外三个**，换一个服务名看日志即可：

  | 代理 | 谁用 | 规则目录 | 挡错了会看到什么 |
  |---|---|---|---|
  | `docker-socket-proxy` | worker-supervisor 起停智能体容器，agent-host 接上入口容器 | `deploy/docker-proxy-runtime/` | 对话或 Worker 起不来；`worker-supervisor` 或 `agent-host` 日志里有 403 |
  | `docker-socket-proxy-images` | worker-supervisor 读镜像清单 | `deploy/docker-proxy-images/` | 运行层页面报 `runtime_unreachable`；新容器照样起，但起之前的运行时契约核对被跳过，`worker-supervisor` 日志里有 `runtime image contract check skipped` |
  | `docker-socket-proxy-collector` | 主机盘点采集器 | `deploy/docker-proxy-collector/` | `collector-host-inventory` 日志里某一轮失败 |

  **单独重建 `docker-socket-proxy` 会打断人**：约 11 秒起不了新容器，正在跑的那一轮对话以「已中断」结束，约 16 秒后显示健康；之后自己恢复，正在跑的 Worker 不受影响，
  同一个对话接着发就行（2027-01-02 同一版 Engine 上量的）。挑没人用的时候做。另外两个重建时没有人在用的连接会断。

**升级到日志带时间的版本之后（遗留 1187）**：`container.logs_tail` 多了一个参数 `since`（从什么时间起），它的定义
因此变了。新的门起来以后，已经启用它的工作区调用 `container.logs_tail` 会被拒绝（409 `operation_definition_mismatch`），
直到做完下面三步；其余六个 Operation 不受影响，新装的主机不用做：

1. 平台管理员：「平台 · 集成」打开 `gatekeeper-docker`，点「审阅并采用」。变化应当只有 `container.logs_tail` 一项。
2. 每个启用了它的工作区，所有者到「系统与授权」打开这个系统，点「与门公告对齐」。
3. 同一个所有者到「能力目录」发布打开的那一条修订。

采用之后，还没做完第 2、3 步的工作区列在 `gatekeeper-docker` 的详情里（「…个工作区还没对齐」），列空就是做完了。
核对：在对话里让智能体读任意一个容器最近 1 小时的日志，每行应当以时间开头。
把门退回旧版本时，同样三步反过来再做一遍；没做之前，同样只有 `container.logs_tail` 被拒绝。

`ragflow` 门同样两步（`gateId` 换成 `gatekeeper-ragflow`）——即使 §3 提到的真实 RAGFlow 凭证未配置，
登记 / 启用 / 发布本身不发起对 RAGFlow 的调用，只用该门自己公布的清单。

**主机上用旧命令行注册过的门**：升级时 core 迁移 0045 把每个没有来源记录的 Gatekeeper 记成工作区自接
（接入人留空，控制台显示「升级前接入，未记录接入人」）。它的地址若正是某个目录实例的地址，「自己接入
的门」那一行会标出对应实例；owner 照上面第 2 步启用该实例，内核会直接认领这个已有的 Gatekeeper（不重复
注册，审计 `gatekeeper.self_connection_linked`），它从此按目录实例的规则（接入包禁用名单、`vetted`、
启用 / 禁用）运行。平台若已暂停这个自接门，启用会被拒（`409 self_connection_suspended`），先在「自己
接入的门」里恢复。

## 6. `request_action(containers.list)` → observed `Container` facts

`request_action` 声明 `channel:'handle'` 但 human 通道同样放行（`application/gateway/
authorize.ts`——只有 `channel:'human'` 才排斥 handle 通道，反过来不排斥）；owner 角色对任何
`minRole` 门槛都满足，不需要额外 Grant：

```bash
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/request_action', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ gatekeeperId: '${GATEKEEPER_ID}', operation: 'containers.list', params: { all: true } }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
```

期望：`{"ok":true,"result":{"status":"ok","data":[...],"observedFactCount":N}}`（`mode:'observe'`
的 Operation 不产生 ActionRequest——见 S2.4 实现说明"判定表"②）。核对图里落了 `Container` Fact：

```bash
psql "$DATABASE_URL" -c \
  "select object_type, identity_key, properties from objects where workspace_id = '${WORKSPACE_ID}' and object_type = 'Container';"
```

期望：每个宿主机上当前存在的容器各一行，`identity_key` 形如 `{"id": "<container-id>"}`，
`properties` 含 `name`/`image`/`state`/`status`。

## 7. 起测试容器，`request_action(container.restart)` 走一遍完整审批

测试容器放进它自己的 compose 项目，因为门只改动管理员勾选过的项目（§5）：

```bash
docker compose -p nexttime-gate-test -f - up -d <<'YAML'
services:
  sleeper:
    image: alpine
    container_name: nexttime-gate-test
    command: ["sleep", "1d"]
    network_mode: none
YAML
docker inspect nexttime-gate-test --format '{{.Id}}'
```

约一分钟后，管理员在「集成 → 门实例 → `gatekeeper-docker` → 编辑」勾上 `nexttime-gate-test` 并保存。
没勾就往下走，批准后请求会以 `failed` 结束，原因写着这个项目不在名单上。

```bash
GATE_TEST_CONTAINER_ID=<上面打印的完整 id>
```

```bash
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/request_action', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ gatekeeperId: '${GATEKEEPER_ID}', operation: 'container.restart', params: { id: '${GATE_TEST_CONTAINER_ID}' } }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
```

期望：`{"ok":true,"result":{"status":"pending_approval","actionRequestId":"...","simulate":
{"description":"would restart container \"nexttime-gate-test\" (...)","detail":{"containers":
[...]}}}}`——`container.restart` 是 `auto_approvable:false`、`await_decision:false`，判定表⑤：
立刻返回 `pending_approval` 与 `simulate`，不等待。记下 `actionRequestId`：

```bash
ACTION_REQUEST_ID=<上面打印的 actionRequestId>
docker inspect nexttime-gate-test --format '{{.State.StartedAt}}'   # 批准前：还是刚 run 的那个时间
```

```bash
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/approve', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ actionRequestId: '${ACTION_REQUEST_ID}' }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
```

批准后由 outbox consumer 异步执行（同一提交内的 `ActionRequestUpdated{approved}` 事件几乎立刻
触发，不需要等 `GATEKEEPER_DRAIN_INTERVAL_MS` 那个 1 分钟兜底 tick）；轮询 `get_action` 到
`executed`：

```bash
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/get_action', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ actionRequestId: '${ACTION_REQUEST_ID}' }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
```

重复上面这条（隔 1-2 秒）直到 `result.status` 变成 `executed`。期望最终状态：`executed`；

```bash
docker inspect nexttime-gate-test --format '{{.State.StartedAt}}'   # 应已变化（真的重启了一次）
```

## 8. 幂等验证——同一 `actionRequestId` 重复 `apply` 不二次重启

第 7 步已经用 kernel 的治理路径重启过一次；这一步直接对门自己的协议端点验证"重复 `apply` 只执行
一次"（`@nexttime/gatekeeper-base` 的 `GatekeeperBase`/`JsonFileIdempotencyStore` 保证——门本身
的单元测试 `gatekeepers/docker/src/transport.test.ts` 已经用假 dockerode 覆盖了这一点，这里是
对真实门服务的端到端复核）。**注意**：再发一次 `request_action` 不是同一件事——那会产生一个
*新的* `ActionRequestId`，会再重启一次，不是幂等测试；幂等测试必须直接打门自己的 `/gate/apply`，
用同一个 `actionRequestId`（docs/wire-contract-conventions.md §1，2026-09-08 决定：字段名从
`idempotencyKey` 改为 `actionRequestId`——`idempotencyKey` 现在只留给 `request_action` 自己的
调用方去重参数）：

```bash
docker compose exec -T kernel node -e "
fetch('http://gatekeeper-docker:8083/gate/apply', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${GATE_TOKEN}'},
  body: JSON.stringify({ operation: 'container.restart', params: { id: '${GATE_TEST_CONTAINER_ID}' }, actionRequestId: 'manual-idempotency-check-1' }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
docker inspect nexttime-gate-test --format '{{.State.StartedAt}}'
```

期望第一次调用：`{"ok":true,"result":{"data":{...},"observedFacts":[...],"replayed":false}}`，
`StartedAt` 相对第 7 步末尾再次变化（这次是直接打门、绕过了内核审批，允许——门本身对
`onBehalfOf`/审批状态一无所知，治理只在内核这一侧强制）。再发一次**同样的请求体**（同一
`actionRequestId`）：

```bash
docker compose exec -T kernel node -e "
fetch('http://gatekeeper-docker:8083/gate/apply', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${GATE_TOKEN}'},
  body: JSON.stringify({ operation: 'container.restart', params: { id: '${GATE_TEST_CONTAINER_ID}' }, actionRequestId: 'manual-idempotency-check-1' }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
docker inspect nexttime-gate-test --format '{{.State.StartedAt}}'
```

期望第二次调用：`"replayed":true`，`data` 与第一次完全相同；`StartedAt` **不变**（没有二次重
启）——这正是 S2.5 验收原文"对自建测试容器 apply container.restart 生效且重复不重启"的字面验证。

### 8.1 门的幂等文件是「没执行」的依据（遗留 287）

门的数据目录（`${NEXTTIME_DATA}/gatekeepers/<门>/`，`gate-host` 下每个实例一个子目录）里的幂等
文件，是内核判断「门上没有记录 ⇒ 什么都没跑」的唯一依据。reaper 查询一条结果不明的请求时，门答
`apply_not_received`，内核就记「没执行」，人或 agent 可能据此重新发起。这个推断只在文件完整时成立：
条目被清掉、文件被删除、清空，或被旧备份覆盖，都会把「执行过」误报成「没执行」。

- 这个门上还有 `executing` 的 ActionRequest 时，**不清理旧条目，不删除、清空、替换或恢复门的数据
  目录**。确认方法：`list_action_requests`（`status: "executing"`，带这个门的 id），或控制台审批历史
  里的「结果不明，平台向门查询中」。
- 要控制文件大小，只清理内核已经结束（`executed` / `failed`）的请求对应的条目。
- 文件已经丢失或回滚时：当时处于 `executing` 的请求一律按「结果不明」处理，到目标系统人工核对，
  不要重新发起。

## 9. 收尾

测试容器删掉以后，管理员把 `nexttime-gate-test` 从名单里取消勾选。

```bash
docker rm -f nexttime-gate-test
# 验收产物，不需要保留；仅在验收前它们不在跑时才停：
docker compose stop gatekeeper-docker gatekeeper-ragflow
```

## 10. S2.13：capability 驱动的连接流程（`request_connection` → `create_connection` → `connect_gatekeeper`）

§5 的目录路径接的是平台目录里的打包门；这里是**不在目录里**的门的接入路径——`request_connection`/
`create_connection`/`connect_gatekeeper`/`list_connection_requests`（`governance/connections`），
面向"某个用户想通过对话或 web 的连接系统页接入一个系统，owner 审核并把它授权给该用户"这个场景，走
kernel 的 HTTP/WS capability 接口。它和 §5 背后是同一个落地函数（`application/gates/landing.ts`），
区别只在来源：这里接入的 Gatekeeper 记作工作区自接，平台管理员可以在「集成 → 自己接入的门」里逐个
暂停（暂停后它的每个 Operation 都被拒，观察也一样，并吊销仍在用它的入口 Handle）、再恢复。同一个
工作区在同一个地址上已经有 Gatekeeper 时，`create_connection` 返回 `409 endpoint_already_connected`
（`details.gatekeeperId` 和 `details.gatekeeperName` 指向已有的那个；控制台在地址字段下写出它的名字，并可以「在列表里找到」它的卡片），
什么也不保存——要更新清单用「重新读取门的清单」，换密钥用
`rotate_connection_secret`（控制台「系统与授权 → 该系统 →「连接密钥」→「重新签发连接密钥」」）。"同一地址"按归一化比较：
scheme 与主机名不分大小写，主机名末尾的点、默认端口（http 80 / https 443 / ssh 22）、地址里的用户名密码、查询串和
片段、路径末尾的斜杠都不算不同；中文等非 ASCII 主机名按 punycode 比较，路径里的 `%xx` 转义统一大小写
（不必转义的字符按原字符比较）。数据库按同一规范写法再加一道唯一约束。
平台在「自己接入的门」里只看到目标和门地址的协议、主机与端口，路径、参数等完整地址只在工作区自己的视图里。
暂停只管这一条连接：同一个门换一个主机名或 IP 再接入，算一条新连接。要让工作区不能再自己接入某一类门，
在「集成 → 接入包」里把对应接入包的模式从「自助」改掉。

本节复用 §4 建好的 workspace/owner（`WORKSPACE_ID`/`OWNER_ID`/`OWNER_KEY`），并需要一个第二个用户
（`member` 角色）——没有的话先用 `bootstrap.js add-principal` 建一个：

```bash
docker compose exec -T kernel node dist/cli/bootstrap.js add-principal \
  --workspace "${WORKSPACE_ID}" --name "member" --role member
# 记下 principal id 与 key：
MEMBER_ID=<member-uuid>
MEMBER_KEY=<member-api-key>
```

以下全部经 `POST /api/cap/<name>`（human 通道，`Authorization: Bearer <api-key>`）。`request_
connection` 与 `create_connection` 都可以用 owner 自己的 key 发起（owner 对 Handle 通道 capability
同样放行，见 §6 的既有说明）。

**打包门（`gatekeeper-docker` / `gatekeeper-ragflow`）不再走这条路**（v0.10.1 后，STATUS 遗留 36 /
S5.5）：它们启动即向内核自注册进平台目录（P-B1，`gate_instances`），owner 若把自连的门指向目录里实例
的地址，得到的是一个绕过目录规则（接入包禁用名单、`vetted`、启用 / 禁用）的 Gatekeeper——
`create_connection` 现在对命中任何 `gate_instances.endpoint`
的地址（按解析后的 host 比对，宿主 `gate-host:8083` 下整个 `/i/*` 一并覆盖）直接返回
`400 endpoint_is_platform_gate`，不发起任何网络调用。打包门的工作区接入路径是目录路径：管理员在集成
页把实例设为启用，owner 在工作区"系统接入"页一键启用（`enable_gate_instance`，同时发布其
Operation，不需要 `publish_manifest`），之后照常 `connect_gatekeeper`。`accept_s2.sh` 的 docker 门
就是这样接的（先断言旧自连被拒，再走目录路径；管理员那一步在脚本里以 SQL 只做 `discovered` →
`enabled`，`disabled` 与非 `platform_preset` 接入包按管理员决定原样失败）。

**自连门用自己的连接密钥（R-01，维护者决定 D-01，2026-10-02 评审）**：平台 `gate_token` 只发给平台
目录里的实例（打包门、门宿主实例——内核按 `gate_instances.endpoint` 的 host 判定）；`create_connection`
接入的自连门拿到的是它**自己的**连接密钥，内核绝不把 `gate_token` 发给 owner 填的地址。owner 先调
`mint_connection_secret`（控制台"直接注册门"表单打开时自动做，只显示一次），把返回的 `connectionSecret`
写进门的 `GATE_KERNEL_TOKEN_FILE` 指向的文件并重启门，再 `create_connection` 带上同一把
`connectionSecret`；内核只存它的非秘密 salt、每次调用时重新派生。一把密钥只用一次（遗留 711）：签出后
24 小时内用于一次 `create_connection` 或一次换地址申请，用过的、轮换下来的再拿来接入会得到 `409
connection_secret_in_use`，过期的（包括升级到 core 0058 之前签出、还没用的）得到 `409
connection_secret_expired`，重新签一把即可。换密钥：`rotate_connection_secret`
（控制台"系统与授权 → 该系统 →「连接密钥」→ 重新签发连接密钥"），旧密钥立即失效。`endpoint` 与 `manifestSource` 都要过
内核的出站目标判定（R-27）：裸服务名 / `localhost` / 回环 / 链路本地 / 平台两个子网一律
`400 connection_target_refused`；确需把自连门跑在平台网络上时，由操作员把主机名加进 `.env` 的
`NEXTTIME_CONNECTION_ALLOW_HOSTS` 并重建 kernel（更好的做法是把它做成打包门）。**公网地址必须用
`https://`**（遗留 413）：每次调用自连门都带着它的连接密钥，`connected_account` 方式还会把凭证发给它，
`http://` 连公网地址会让这些明文经过互联网，所以同样 `400 connection_target_refused`
（`details.reason` 为 `plaintext-public`）；已经接入的这类门，内核之后对它的每次调用都以 `target_refused`
失败，不发出任何请求。内网地址（RFC 1918、CGNAT、IPv6 ULA）照旧可以用 `http://`；名字只要解析出一个公网地址就按公网算。

下面用一个**不在目录里**的门演示 S2.13 的流程（例如你自己在 `control` 网络之外起的一个 `http` 门；
把 `<gate-endpoint>` 换成它的地址）：

```bash
# 0. mint_connection_secret —— 这个门自己的连接密钥（只显示一次）；写进门的 GATE_KERNEL_TOKEN_FILE
#    指向的文件并重启门，再做第 3 步
curl -s http://kernel:8080/api/cap/mint_connection_secret \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' -d '{}'
# {"ok":true,"result":{"connectionSecret":"ntgc1_..."}}
CONNECTION_SECRET=<ntgc1_...>

# 1. request_connection —— 产生一张连接请求卡片
curl -s http://kernel:8080/api/cap/request_connection \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"kind":"http","target":"my-system"}'
# {"ok":true,"result":{"connectionRequestId":"<cr-uuid>","status":"requested"}}
CONNECTION_REQUEST_ID=<cr-uuid>

# 2. list_connection_requests —— owner 的连接队列里能看到这张卡片
curl -s http://kernel:8080/api/cap/list_connection_requests \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"status":"requested"}'

# 3. create_connection（本仓库对派发文字 complete_connection 的实现，见 governance/connections/
#    service.ts 头注释的命名对照表）—— 用门自己的地址完成这张请求；门只用共享 env 凭证时
#    credentialKind 传 'shared'，不经过 ConnectedAccount 存储。地址若命中平台目录里的实例 → 400
#    endpoint_is_platform_gate（见上）；指向平台网络 → 400 connection_target_refused。
curl -s http://kernel:8080/api/cap/create_connection \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"connectionRequestId\":\"${CONNECTION_REQUEST_ID}\",\"kind\":\"http\",\"target\":\"my-system\",\"endpoint\":\"<gate-endpoint>\",\"connectionSecret\":\"${CONNECTION_SECRET}\",\"credentialKind\":\"shared\"}"
# {"ok":true,"result":{"gatekeeperId":"<gk-uuid>","importedOperationNames":[...],"connectionRequestId":"<cr-uuid>"}}
GATEKEEPER_ID_2=<gk-uuid>

# 4. publish_manifest —— 一次性发布这份新导入的整份草稿清单（也可以用 meta 分组的 publish_operation
#    逐条发；自接门的清单不会自动发布）。drafts 是先用 list_operations
#    读到的草稿（name + draftDigest，#592 起必填）；读完之后草稿有变时 409 draft_changed，不发布任何草稿
DRAFTS=$(curl -s http://kernel:8080/api/cap/list_operations \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"gatekeeperId\":\"${GATEKEEPER_ID_2}\"}" \
  | jq -c '[.result.items[] | select(.status == "draft") | {name, draftDigest}]')
curl -s http://kernel:8080/api/cap/publish_manifest \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"gatekeeperId\":\"${GATEKEEPER_ID_2}\",\"drafts\":${DRAFTS}}"

# 5. connect_gatekeeper —— 把这个门授予 member 的入口 agent（写一条 capability_grants）
curl -s http://kernel:8080/api/cap/connect_gatekeeper \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"gatekeeperId\":\"${GATEKEEPER_ID_2}\",\"principalId\":\"${MEMBER_ID}\"}"
```

期望：第 3 步 `importedOperationNames` 与该门 `describe_operations` 报的 Operation 名字一致；
`docker compose exec -T kernel psql ...` 查 `capability_grants` 表能在第 5 步之后看到
`capability='gatekeeper'`、`scope->>'resourceScope'` 等于 `GATEKEEPER_ID_2` 的一行。

`connect_gatekeeper` 对 `find_operations` 的效果具体落在哪——**只影响 execute 类 Operation**（§11
"观察免审，只有 execute 受凭证门槛"，`application/task/service.ts` 的 `findOperations` 与
`findProcedures` 的 `stepUsableByCaller` 遵守同一条规则）：`containers.list`/`container.inspect`/
`compose.ls`/`container.logs_tail` 这四个 observe 类 Operation，`member` 的入口 agent 在第 5 步
**之前**就已经能通过 `find_operations` 看到（观察不需要门授权）；`container.restart`/`compose.up`/
`compose.down` 这三个 execute 类 Operation，只有第 5 步之后才会出现在 `member` 的
`find_operations` 结果里，且要等 `member` 下一次（重新）签发入口 Handle 才生效——`ensureEntryHandle`
已有的缓存策略（剩余 ttl < 10% 才重签）意味着这不是实时的，要么等自然重签、要么重启该用户的入口
容器强制刷新。

## 11. `ragflow` 门——若本机有可用的 RAGFlow 实例

§5 已从目录启用并发布了 `ragflow` 门的清单（`kb.list kb.documents retrieve document.upload
document.parse`）。若 `${NEXTTIME_DATA}/secrets/gatekeeper-ragflow.env` 已填入真实
`RAGFLOW_BASE_URL`/`GATE_CREDENTIAL_RAGFLOW_API_KEY` 并重启过 `gatekeeper-ragflow`
（`docker compose up -d --force-recreate gatekeeper-ragflow`，env_file 改动不会自动生效），可以
同 §6 的方式跑 `request_action(kb.list)`，核对 `objects` 表出现 `object_type = 'KnowledgeBase'`
的行。本机没有可用 RAGFlow 部署时，跳过本节，§3/§5 的服务可达性 + 目录启用与清单发布已经是 S2.5 对
`ragflow` 门的完整交付范围；`document.upload` 的真实文件上传 + `ontology/ops-assets-v2.yaml` 见
§13（S3.4）。

### 11.1 RAGFlow 走 https 且证书自签时：用 `GATE_TLS_CA_FILE`，不要关校验

RAGFlow 的 edge（nginx）通常用一张自签证书终止 TLS，且签给某个 DNS 名（CN/SAN 里没有主机 IP）。
`gatekeeper-ragflow.env` 里**不要**写 `NODE_TLS_REJECT_UNAUTHORIZED=0`（它关掉门进程全部出向 TLS
校验）——**fix/gate-protocol-hardening 之后，这不再只是一条 warn**：门在启动阶段（读 manifest/建
transport 之前）就会检测到这个变量并直接拒绝启动（`assertTlsNotDisabled`，
`@nexttime/gatekeeper-base` 的 `tls.ts`），容器进入重启循环而不是带着关闭的证书校验静默跑起来。
正确做法是把那张证书交给门、并告诉门按哪个名字校验：

```bash
set -a; . ./.env; set +a
# 1. 从 edge 抓下证书（本机 443；改成你的 edge 地址），落到门已挂载的数据目录下
mkdir -p "${NEXTTIME_DATA}/gatekeepers/ragflow/tls"
echo | openssl s_client -connect 127.0.0.1:443 2>/dev/null \
  | openssl x509 -out "${NEXTTIME_DATA}/gatekeepers/ragflow/tls/edge.pem"
chown -R 10001:10001 "${NEXTTIME_DATA}/gatekeepers/ragflow/tls"
# 看一眼证书签给了哪个名字（SAN 里的 DNS 名）
openssl x509 -in "${NEXTTIME_DATA}/gatekeepers/ragflow/tls/edge.pem" -noout -subject -ext subjectAltName

# 2. secrets/gatekeeper-ragflow.env 里：去掉 NODE_TLS_REJECT_UNAUTHORIZED，加上
#    GATE_TLS_CA_FILE=/data/gate/tls/edge.pem        （容器内路径：数据目录挂在 /data/gate）
#    GATE_TLS_SERVERNAME=<证书 SAN 里的 DNS 名>       （RAGFLOW_BASE_URL 用 IP 时必需）

# 3. 重启门并验证：health 200；随后 §11 的 kb.list observe 应正常返回，且门日志里无 tls warn
docker compose up -d --force-recreate gatekeeper-ragflow
docker compose logs --since 1m gatekeeper-ragflow | grep -ci 'NODE_TLS_REJECT_UNAUTHORIZED'   # 期望 0
```

证书轮换后重做第 1 步并 `--force-recreate` 即可；CA 文件读不到时门拒绝启动（不会静默退回系统信任库）。
## 12. 已知偏离 / 待确认（PR 中一并说明）

- **`compose.up`/`compose.down` 是"启动/停止该 compose 项目下已存在的容器"，不是完整的
  `docker compose up/down`**：镜像里只有 `dockerode`（Docker Engine API），没有 `docker
  compose` 二进制（任务原文"no docker CLI in the image"）——不拉镜像、不创建/重建服务、不管理
  network/volume。见 `gatekeepers/docker/README.md`"compose.up/compose.down — 已知偏离"。S2.5
  验收原文只要求 `container.restart` 的幂等 apply，没有把 `compose.up`/`compose.down` 的真实语义
  列入验收范围，因此这个简化没有拿掉任何验收覆盖。
- **`document.upload` 不支持真实文件内容（S2.5；S3.4 已修复）**：S2.5 版本只能创建 RAGFlow 的
  `type=empty` 空占位文档——`HttpTransport` 只发 JSON body，RAGFlow 的真实文件上传要求
  `multipart/form-data`。S3.4 加了 `RagflowTransport`（`gatekeepers/ragflow/src/transport.ts`）
  专门处理这一个 Operation，见 §13。
- **RAGFlow 的 `{code, data}` 错误信封对协议不可见**：一次 `code != 0` 的 RAGFlow 响应会被这个
  门当成`ok:true`（HTTP 200），`observedFacts` 为空——调用方需要自己检查 `data.code`/
  `data.message`。见 `gatekeepers/ragflow/README.md`。
- **`register-gatekeeper` 已移除（P0b）**：它曾与 S2.13 的 capability 流程并存，作为主机操作员不经
  用户 / Grant 模型的 shell 路径。P0b 把接入收敛成一条落地路径（`application/gates/landing.ts`，静态
  守卫测试保证它是 Gatekeeper 与来源记录的唯一写入者），打包门走目录（§5），其余门走工作区自接（§10）；
  这个子命令现在只报用法错误。
- **`compose.up`/`compose.down` 的 `await_decision` 未在 S2.5 派发文字里明确给出**：本次实现
  设为 `true`（与 `container.restart` 的显式 `false` 不同）——高影响半径的操作默认走同步等待
  批准的路径，更保守；`gatekeepers/docker/manifest.json`/`README.md` 已记录这个判断。
- **`document.upload`/`document.parse` 的 `await_decision` 同理设为 `true`**：S2.5 派发文字只
  给了两者的 `blast_radius`（medium/low），未提及 `await_decision`/`auto_approvable`——沿用
  `@nexttime/gatekeeper-base`'s `importOpenApi` 对新导入 execute 类 Operation 的既有默认
  （`auto_approvable:false, await_decision:true`，owner 必须先审后发布，I17）。**S3.4**：
  `document.parse` 的 `auto_approvable` 改成了 `true`（`await_decision` 不变，仍是 `true`）——见
  §13，这份清单是手写、经过审阅的，不是 `importOpenApi` 草稿，S2.5 保留下来的保守默认在这次审阅
  后不再适用于这一个 Operation；`document.upload` 的 `auto_approvable`/`await_decision` 不变。
  **S11 P1-F** 又把 `document.parse` 改回 `auto_approvable: false`，影响级改为 `medium`，见 §13。
- **镜像构建未在本机验证**（Docker 不在这台开发机上）：`docker compose build gatekeeper-docker
  gatekeeper-ragflow`（§2）、`docker compose up`（§3）及之后所有步骤都需要在目标主机上首次跑一
  遍——这正是本 runbook 存在的原因。
- **`docker-socket-proxy-gate` 的 healthcheck 和加固是跑过的**：镜像里有 `wget`，`cap_drop: [ALL]` 加只读根文件系统下 haproxy 能起来。
  CI 的 `docker-proxy` 作业每次都照 compose 的这几项起这个镜像、跑一次它的 healthcheck；staging 预演起的是整套栈。


## 13. S3.4：`ragflow` v2 清单（真实文件上传 + `document.parse` 自动批准）+ 本体 v2 + 采集器 phase 4

`gatekeepers/ragflow/manifest.json` 的两处变化（`gatekeepers/ragflow/README.md` 有完整推理）：

- `document.upload` 现在真的把文件内容传给 RAGFlow（`?type=local` + `multipart/form-data`），不
  再是 S2.5 版本的 `?type=empty` 空占位——`RagflowTransport`（`src/transport.ts`）替这一个
  Operation 手写 multipart 请求，其余 Operation 不变。
- `document.parse` 现在 `auto_approvable: true`（`blast_radius` 仍是 `low`）——沿用 workspace
  内置的低影响半径自动批准默认（`governance/policy/engine.ts` 的
  `effectiveWorkspaceAutoApprove`），除非该 workspace 显式关闭了它。
  **S11 P1-F 已改回**：重新解析会删掉文档原有的全部分块（含人工添加、修改的），所以现在是
  `blast_radius: medium`、`auto_approvable: false`，每次都要人批，见下面的「升级后收紧
  `document.parse`」和 `gatekeepers/ragflow/README.md`。

### 升级后收紧 `document.parse`（S11 P1-F）

打包门和 RAGFlow 预设的清单里，`document.parse` 从 `low` / 可自动批准改成 `medium` / 不可自动批准
（新描述里也写明重新解析会删掉原有分块）。升级到带这个改动的版本之后：

1. 已启用或已禁用的 `ragflow` 门（打包门或预设实例）重新 announce 时，新清单不会直接生效，而是挂成
   「新清单待采用」（R-18）。在此之前 `document.parse` 照旧按旧分类执行：分类不进定义摘要，所以对它的
   调用不会因为待采用而被拒。「未启用」的实例直接采用新清单。
2. 平台管理员在「平台 · 集成」打开这个门，核对变化：只有 `document.parse` 的影响级（low → medium）和
   可否自动批准（是 → 否），确认采用。描述不是治理字段，它的变化不在这里显示。
3. 已经启用这个门的每个工作区，所有者到「系统与授权」→ 这个系统的详情 →「已部署 Operation 的治理
   字段」对齐一次。这是收紧，直接生效，不用发布修订。没对齐之前，这个工作区里已部署的
   `document.parse` 仍是旧分类，仍会自动批准。对齐只改治理字段，已部署副本的描述仍是旧文字，
   没有删除分块的提醒；只有新部署的副本带新描述。

**窗口前（只读）**：列出哪些工作区部署了 `document.parse`，升级后按这张表逐个通知所有者对齐，结果记进
`docs/private/`。按已部署的 Operation 查，不只看 `workspace_gate_links`，这样没有关联行的工作区也列得出来：

```bash
docker compose exec -T postgres psql -U nexttime -d nexttime -c "
begin transaction read only;
select w.name as workspace, o.workspace_id,
       o.identity_key ->> 'gatekeeperId' as gatekeeper_id,
       o.properties ->> 'blast_radius' as blast_radius,
       o.properties ->> 'auto_approvable' as auto_approvable,
       l.gate_id
  from objects o
  left join workspaces w on w.id = o.workspace_id
  left join workspace_gate_links l
    on l.workspace_id = o.workspace_id
   and l.gatekeeper_object_id::text = o.identity_key ->> 'gatekeeperId'
 where o.object_type = 'Operation'
   and o.identity_key ->> 'name' = 'document.parse'
   and o.properties ->> 'status' = 'published'
 order by w.name;
rollback;" </dev/null
```

`gate_id` 为空的行没有经平台目录接入：它的 Gatekeeper 是旧的注册路径（`register-gatekeeper`）建的，或是
工作区自己接的门。前一种在对齐时会报 `no_announced_manifest`，所有者要先在「系统与授权」从平台目录接入
这个 `ragflow` 门（按地址关联到已有的 Gatekeeper，不新建），再对齐；下面的临时办法也要等关联之后才管得到
它。工作区自己接的门不用平台的清单，这次改动不影响它。

**对齐完成前的临时办法**：平台管理员可以在「平台 · 集成」→ `ragflow` 接入包的「允许调用的操作」里停用
`document.parse`。经平台目录接入的工作区从下一次调用起都会拒绝它；全部对齐后再恢复。

**核对（只读）**：对齐后，这个工作区「已部署 Operation 的治理字段」或 `list_operations` 里的
`document.parse` 是 `medium`、不可自动批准。不要用真实参数发 `request_action` 来核对：那是一条真的解析
请求，被批准就会删掉分块。要验证审批路径，`document_ids` 用一个不存在的 id，看到 `pending_approval` 后
立即拒绝这条请求。

### 13.1 验证真实文件上传

```bash
# request_action(document.upload) —— 同 §7 的完整审批流程（medium 半径，仍需人工批准）
curl -s https://<host>:8443/api/cap/request_action \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"gatekeeperId":"<ragflow-gatekeeper-id>","operation":"document.upload",
       "params":{"dataset_id":"<dataset-id>","name":"note.txt","content":"hello from S3.4","encoding":"utf8"}}'
# approve_action_request（decisionId 来自上一条的返回）……同 §7，此处从略

# 核对 RAGFlow 那一侧真的收到了文件内容（不是空占位）——GET 这份 Document 或直接在 RAGFlow 自己的
# UI/API 里看 size 字段：应等于 "hello from S3.4" 的字节数（15），不是 0。
```

### 13.2 发布本体 v2 + 采集器 phase 4 验收

`ontology/ops-assets-v2.yaml`（`KnowledgeBase`/`Document`/`part_of`/`served_by`）的发布步骤、
`collector-host-inventory` 的 `RAGFLOW_GATEKEEPER_ID` 配置、`observe_operation` scope、以及
`Document part_of KnowledgeBase`/`KnowledgeBase served_by Gatekeeper` 的 `traverse`/`explain`
验证，全部在 `docs/runbooks/host-collector.md`（§1 "S3.4"、§2 "`observe_operation`"、§3 "S3.4（可
选）"、§4.5）——不在本文件重复，`ragflow` 门本身（本文件 §5/§11）与本体/采集器（
`host-collector.md`）是两个独立的验收面。


## 14. P-B2a：通用门宿主 `gate-host`（`http` / `mcp` 实例不再各起一个容器）

设计与决定：`docs/graph-ai-middle-platform-design.md` §6.3 "通用门宿主"、`docs/development-tasks.md`
P-B "P-B2 再拆与决定" 决定 ⑥–⑬。一句话：**一个** `gatekeeper-base` 容器以 `GATE_MODE=host` 起来，管理员
在集成页建的每个通用 `http` / `mcp` 实例都由它承载；实例定义它自己从内核拉，凭证由浏览器直接投递给它，
内核从头到尾不经手凭证。

### 14.1 主机首次启用（v0.10.0 起，一次性）

```sh
# 1) 补数据目录、目录属主与新密钥（三个脚本都幂等；host-env-init 把 gate-host/ chown 给 10001——
#    漏掉这一步宿主首次接管会报 EACCES；gen-handle-keys 只新增 secrets/gate-host-store.key，
#    既有 handle.key / internal.token / gate.token 不动）
NEXTTIME_DATA=<data-dir> sh scripts/host-bootstrap.sh
NEXTTIME_DATA=<data-dir> sh scripts/host-env-init.sh
NEXTTIME_DATA=<data-dir> sh scripts/gen-handle-keys.sh
# 2) 构建并起宿主；caddy 也要重建（Caddyfile 新增 /gate-host/* 路由）
docker compose build gate-host caddy
docker compose up -d gate-host caddy
# 3) 看宿主自己的存活路由（无需 token；只报实例 id / 就绪 / Operation 数，不含任何凭证）
docker compose exec gate-host node -e "fetch('http://127.0.0.1:8083/healthz').then(r=>r.text()).then(console.log)"
```

宿主要的三份 secret 与一个只读挂载：`gate_token`（内核 → 门，与打包门同一份）、`internal_gate_host_to_kernel`
（宿主 → 内核：拉定义 + announce；R-03 起是宿主自己的派生凭证，挂在 `/run/secrets/internal_token`，
`scripts/derive-internal-tokens.sh` 生成；内核只让它 announce 管理员建的门宿主实例，打包门实例一律 403，
反之打包门的凭证也 announce 不了门宿主实例）、`gate_host_store_key`（宿主自己的静态加密密钥，`secrets/gate-host-store.key`）、
`config/handle.pub`（验浏览器带来的 5 分钟平台 JWT——与 llm-proxy 挂的是同一个文件）。全部在
`docker-compose.yml` `gate-host` 服务块里，不需要 `.env` 新变量。

### 14.2 全程在浏览器里（不登主机）

1. 管理 → 集成 → 门实例 → **新建门宿主实例**：填稳定 id（就是 `GATE_ID`，也是宿主上的路径 `/i/<id>`）、
   种类（`http` / `mcp`）、目标地址（compose 内部主机名或内网 URL；例如 fixture MCP 是
   `http://fixture-mcp:8080/`）、凭证模式（`shared` 一份共用 / `connected_account` 每人一份）、`http` 可填
   OpenAPI 文档 URL 让宿主导入 Operation（`http` 必填）、接入包。接入包默认是这个系统自己的（按 id 生成，
   可改；同一系统的几个实例填同一个名字），名字新的由内核建成 `platform_preset`；选通用接入包 `mcp` / `http`
   则和工作区自连的同类系统共用（P1）。实例落库为 `discovered`，显示"等待宿主接管"。宿主拉定义时连同接入包
   一起拿到，announce 的就是这个接入包。
2. 宿主每 `GATE_ANNOUNCE_INTERVAL_SEC`（默认 60 s，首次立刻）拉一次定义：`mcp` 实例对目标发 `tools/list`
   导入工具、`http` 实例拉 OpenAPI，成功即 announce（`endpoint = http://gate-host:8083/i/<id>`），页面上
   出现心跳时间与 Operation 数；目标不可达则**不 announce**，宿主日志一行 warn，下一轮重试。
3. 需要凭证的实例：详情抽屉 → **录入共享凭证** → "获取 5 分钟令牌"（`issue_gate_host_token`）→ 填 Bearer
   token 或原始 JSON → 提交。浏览器把凭证 `POST` 到 `/gate-host/i/<id>/gate/connected-accounts`，caddy 转
   给宿主，宿主验 JWT（`aud` / `typ` / `gate` = 路径 id / 5 分钟）后按 JWT 里的槽位（`__shared__`）落盘。
   R-69：实例还没被接管也能录入（凭证路由按宿主内存表解析，不要求已建成）；`mcp` 实例的共享凭证落盘后，宿主
   **在应答前**立刻带着它重新握手（`tools/list`）并 announce——`tools/list` 本身要认证的目标就是这样接管的，
   不必等下一轮。凭证被目标拒绝时照样落盘（应答仍是 `stored`），实例保持未接管，`/healthz` 的 `buildError`
   给出原因（如 `responded 401`）；已接管的实例换错凭证时保留原有构建，不会掉线。
   `connected_account` 实例由每个成员在工作区"系统接入"页 **录入我的凭证**（`issue_gate_credential_token`，
   槽位 = 自己的 Principal）；成员凭证不参与握手，所以 `tools/list` 要认证的目标目前只能用 `shared` 模式接入。
4. 宿主接管后（有心跳、有 Operation 数、端点是 `http://gate-host:8083/i/<id>`）在详情抽屉 **启用** 实例——
   与打包门同一步，管理员复核过端点再放行；系统自己的接入包新建即**平台预置**，挂在通用接入包上的实例要把
   `mcp` / `http` 设为平台预置（P-B2a 起允许；`cli` / `ssh` 仍不能；设了以后工作区不能再自己接入这一种类的系统）
   → 工作区"系统接入"从平台目录一键启用 → 能力目录出现工具。宿主尚未接管时启用会得到 409 `gate_not_ready`。
   内核与宿主要同版升级：旧宿主不认接入包字段，对挂在系统接入包上的实例 announce 通用名，被拒 409
   `identity_mismatch`，实例停在"等待宿主接管"。
5. 删除：只有宿主实例可删，且要先没有工作区链接（否则 409 `gate_in_use`，先在实例上"禁用"）。宿主下一轮
   拉定义时把它从内存表摘掉，`/i/<id>/*` 立即 404，并删除 `${NEXTTIME_DATA}/gate-host/<id>/` 里的加密凭证目录
   （同名新建不会继承旧凭证）。

### 14.3 信任边界对照

- 宿主上除 `POST` / `DELETE /i/<id>/gate/connected-accounts` 外的每条路由只认 `gate_token`——浏览器没有；这两条
  路由则**只**认平台 JWT——内核（持 `gate_token`）也写不了任何槽位。
- 平台 JWT 用内核的 Handle 私钥签，但 `typ` 独立、带 `aud`、声明形状与 Handle 互斥：它在内核那边过不了
  Handle 校验，真 Handle 在宿主这边也过不了（两条都有单测）。
- 宿主只从 JWT 拿写入槽位，请求体里的 `onBehalfOf` 被忽略；`__shared__` 不是 UUID，撞不上任何 Principal。
- 内核既不知道宿主地址也没有到宿主的凭证：定义是宿主拉的，心跳是宿主发的，与打包门完全一致。

### 14.4 按预设接入（S11 P1-F：RAGFlow）

平台随内核镜像带一组**接入预设**（仓库根 `connectors/<名字>/`，镜像里是 `/app/connectors`，内核读
`CONNECTOR_PRESETS_DIR`）：每个预设固定一个系统的传输种类、凭证模式、整理好分类的 Operation 和接入包名，
不含地址也不含凭证。第一个是 `ragflow`：打包门 `gatekeepers/ragflow/manifest.json` 去掉 `document.upload`
（multipart，通用 http 传输发不了）后的四个 Operation，`gatekeepers/ragflow/src/manifest.test.ts` 保证两者
一致。预设是平台目录数据，不是能力包组件。

1. **平台 · 集成 → 门实例 → 新建门宿主实例 →「接入什么」选 RAGFlow**（能力包详情里「需要平台接入」的
   `ragflow` 行对平台管理员直接给出这条链接）。只填 RAGFlow 的访问地址（不带 `/api/v1`）；名称默认
   「RAGFlow」，门 ID 默认 `ragflow`（已有实例时 `ragflow-2`……）。实例归到接入包 `ragflow`，新建即
   平台预置。表单先列出四个 Operation 和要准备的凭证。
2. 宿主下一轮拉定义时，Operation 随定义一起下发（`GET /internal/gate-host/instances` 的 `operations`），
   **不访问目标**就建成并 announce——所以地址填错也会先「接管」，`test_gate_instance` / 第一次调用才会
   暴露连不上。
3. 之后同 §14.2 的 3–4 步：详情抽屉录入共享凭证（RAGFlow 的 API key，`Authorization: Bearer`）→ 启用 →
   工作区从平台目录一键启用。

与打包门的差别和边界：

- 没有 `document.upload`；要上传文件仍用打包门（遗留：通用 http 传输的 multipart 绑定）。
- 门宿主没有按实例的信任：RAGFlow 用自签证书时，预设实例连不上，请继续用打包门（§11.1）。**不要**给
  `gate-host` 设 `GATE_TLS_CA_FILE` / `GATE_TLS_SERVERNAME`：前者是**唯一**信任锚
  （`gatekeeper-base/src/tls.ts`），门宿主所有实例共用一个出站 fetch，设了会替换所有实例的信任，其他用公网
  证书的 http / mcp 实例全部握手失败；后者同样对所有实例生效（遗留：门宿主没有按实例的私有 CA）。
- RAGFlow 的 `{code, data}` 应用层错误对门协议不可见，打包门同样如此（`gatekeepers/ragflow/README.md`）。
- 两者不能共用接入包 `ragflow`，看的是 `connectors` 里 `ragflow` 这一行，不是容器在不在跑：
  - 打包门 `gatekeeper-ragflow` announce 过一次，这一行就是 `packaged = true`，之后停掉或删掉容器也还在：
    预设显示「已由打包的门接入」，按预设新建被拒 409 `connector_packaged`。打包门的退役要主机窗口，另记遗留
    （只停容器不够，还要处理这一行接入包和打包门的门实例）。
  - 反过来，先按预设接入（这一行是 `packaged = false`），之后**不要再启用打包门**：给
    `gatekeeper-ragflow` 配好 env 让它起来，它的 announce 会被拒 409 `connector_not_packaged`，门不会出现，
    门日志每轮一行 warn。
- 升级改了预设的 Operation：宿主下一轮拿到新的 Operation，**保留凭证**重建并重新 announce。已启用或已禁用
  的实例，内核把它挂成「新清单待采用」（R-18），平台管理员在实例详情里确认之前，生效的仍是旧清单（定义变了
  的 Operation 按遗留 K 先拒绝调用）；还是「未启用」（`discovered`）的实例没进任何工作区，直接采用新的 Operation。
- 只回退代码（不恢复库）时：旧版内核读不懂定义里的 `preset`，拉定义时不再列出预设实例。回滚时如果新版
  门宿主在旧内核起来后还在运行，就会把预设实例当作已删除并清掉它的凭证目录（旧版门宿主不会碰这个目录）。
  - 回退前先只读列出受影响的实例：
    `select gate_id, status from gate_instances where hosted and definition ? 'preset';`
  - 结果非空时，先 `docker compose stop gate-host`，再回滚其余服务，最后启动旧版 `gate-host`，凭证目录就能
    保留；如果已经被清掉，升回来后要重新录入 RAGFlow 的 API key。
  - 回退期间这些实例不在旧版里，有工作区链接的会变成 lost。
  - 用窗口前的备份整库恢复时没有这个问题（库里本来就没有预设实例）。
