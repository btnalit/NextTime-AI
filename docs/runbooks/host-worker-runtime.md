# Runbook：host-worker-runtime（agent 运行时镜像与 supervisor 常驻模式）

对应任务：development-tasks.md § S1.5（本 runbook 覆盖前半：`worker-runtime` 镜像 +
`worker-supervisor` 常驻模式）。占位符取值见 `docs/private/`（不入库）。前置：E1–E4（gVisor 已
验证或已在 `.env` 回退 `runc`、数据目录已建、`.env` 已生成、Postgres 已起）；`models/models.json`
（S7-A 起单独目录，不再是 `config/models.json`）须是有效的 pi `models.json`（见 §3）。
**`DOCKER_GID` 更新（fix/socket-proxy-and-backup-user）**：
`worker-supervisor` 不再直接挂载 `/var/run/docker.sock`——它现在经 `docker-socket-proxy`（新
`dockerapi` 网络，`DOCKER_HOST=tcp://docker-socket-proxy:2375`）访问 Docker Engine API，`.env` 里
的 `DOCKER_GID` 因此不再是这个服务的前置条件（下面 §10 那条 EACCES crash-loop 记录已成历史，见该
条自己的更新说明）——`DOCKER_GID` 本身仍要设置，只是现在只服务于 `gatekeeper-docker`（见
`docs/runbooks/host-gatekeepers.md`），不在本 runbook 的验收路径上。
`${NEXTTIME_DATA}/config/egress-sources.json` 必须是 `10001:10001 0644`（worker-supervisor 每次
spawn / stop 原地改写它；root 属主时写入 `EACCES`，S1.5a 起不挡 spawn，但登记不生效，egress-proxy
把该容器的出网判为 unknown-source 拒绝，见 §10）。v0.43.0 起 `scripts/host-env-init.sh` 与
`scripts/apply-release.sh` 每次运行都把它设成这个属主与权限，不再需要手工 `chown`。

## 1. 目的

`worker-runtime` 镜像（`deploy/worker-runtime/Dockerfile`）是入口容器与（后续 S2.8/S2.9）Worker
容器共用的唯一镜像：`node:24-bookworm-slim` + pi（版本见根目录 `pi.version`，当前 1.11.0；`deploy/worker-runtime/pi/` 的锁文件钉死它的整棵依赖树）+
`@nexttime/platform-extension` + `git curl python3 pip build-essential ripgrep` + 固定版本的 `fd`（官方静态构建，校验 SHA-256，见 `pi-upgrade.md` 2.2）。`worker-supervisor` 的常驻模式
（`POST /resident/spawn` 等）按用户拉起该镜像的常驻容器（设计文档 §7.2）。

本任务不含：agent-host 事件桥（下一个任务把容器 stdout 的 JSONL 事件桥到内核）、内核侧真正的
`AgentRuntime`（当前仍是 `FakeAgentRuntime`，S1.4）。本 runbook 里"能收到 pi 的 RPC 输出"只验证
到"容器起来了、pi 进程在跑"，不含端到端对话。

## 2. 构建镜像

```bash
cd <CODE_DIR>
git fetch origin
git checkout task/s1-5a-runtime-supervisor
docker compose build worker-runtime worker-supervisor
```

`worker-runtime` 服务带 `profiles: ["build-only"]`：`docker compose up` 不会拉起它，只有
显式 `docker compose build worker-runtime`（或 `--profile build-only up`，本 runbook不需要）
才会构建 `nexttime-ai-worker-runtime` 镜像。**日常发版用 `sh scripts/build-images.sh worker-runtime`**
（2026-09-26 起）：它导出真实的 `PI_VERSION` / `PLATFORM_EXTENSION_VERSION` / `BUILT_FROM`，镜像
label 不再是 `dev`，控制台运行层页「pi 运行时」卡片才看得出主机跑的是哪个 pi。构建成功后：

```bash
docker image inspect nexttime-ai-worker-runtime --format '{{.Id}}'
docker run --rm nexttime-ai-worker-runtime pi --version   # 期望输出含 pi.version（1.11.0）；这条命令会因缺
                                                            # NEXTTIME_MODE 等必需 env 而在 entrypoint
                                                            # 里 exec pi 后由 platform-extension 报错退出
                                                            # 非 0——用下面这条只测 pi 本身版本：
docker run --rm --entrypoint pi nexttime-ai-worker-runtime --version
```

## 3. 准备 `models/models.json`

`scripts/host-env-init.sh`（E2）写的占位符是字面 `{}`，**不是**合法的 pi `models.json`
（pi 的 schema 要求 `providers` 字段必填——见 PR body"主机验收结果"）。用真正的生成器覆盖（S7-A，
docs/STATUS.md 维护者决定 2026-09-22 ⑤：目标文件挪到了 `${NEXTTIME_DATA}/models/`，不再是
`config/`）：

```bash
cd <CODE_DIR>
set -a; . ./.env; set +a
make gen-models     # 从 ${NEXTTIME_DATA}/config/llm-providers.yaml 生成 models/models.json
cat "${NEXTTIME_DATA}/models/models.json"   # S1.7 未接入真实 provider 时期望 {"providers": {}}
```

S11 W1a 起 `worker-supervisor` 也只读挂载整个 `${NEXTTIME_DATA}/models/` 目录（挂目录不挂文件：
llm-proxy 用 rename 换掉 `models.json`，单文件挂载会停在旧 inode 上）。它只在每次 spawn Task
容器前读一次这个文件，算 sha256 记进该 WorkerRun 的运行指纹（运行没指定模型时，pi 的默认模型就取自
这里）；文件里没有凭据。读不到时 spawn 照常，只是这次运行的指纹记不下模型这一项。

## 4. 起 `egress-proxy` 与 `worker-supervisor`

```bash
cd <CODE_DIR>
set -a; . ./.env; set +a
# 让 worker-supervisor（非 root uid 10001）能写 egress 登记文件。v0.43.0 起 host-env-init.sh /
# apply-release.sh 每次都会设好；更早的检出手工补这一行（不做时 spawn 仍成功，但登记写不进去，
# egress-proxy 按 unknown-source 拒绝该容器出网）。
chown 10001:10001 "${NEXTTIME_DATA}/config/egress-sources.json" && chmod 644 "${NEXTTIME_DATA}/config/egress-sources.json"
docker compose up -d egress-proxy worker-supervisor
docker compose ps egress-proxy worker-supervisor
```

`worker-supervisor` 只在 `control` 网络（compose 未发布任何主机端口），从主机 `curl` 不到；
它自己的镜像（`packages/worker-supervisor/Dockerfile`，`node:24-bookworm-slim` 基础，未装
`curl`/`wget`）也没有现成的 HTTP 客户端命令行工具——用容器自带的 Node `fetch()` 代替：

```bash
docker compose exec -T worker-supervisor node -e "
fetch('http://localhost:8081/healthz').then(r=>r.text()).then(t=>console.log(t))
"
```

期望 `{"status":"ok"}`。下面的每个 `/resident/*` 调用都用这个 `node -e fetch(...)` 模式
（`-T` 关掉伪 TTY，避免 `docker compose exec` 吞掉后续脚本的 stdin）。

**内部认证**（fix/runtime-hardening，lane-6 review P1-3）：除 `GET /healthz` 外的每条路由现在都
要求 `Authorization: Bearer <调用方凭证>`。R-03 起每条
路由只放行用它的调用方：`/resident/spawn`、`/resident/:id/touch` 只认 agent-host 的凭证；
`/task/spawn`、`/task/:workerRunId`、`/task/:workerRunId/terminate`、`/resident/reclaim`、
`/residents`、`/images` 只认 kernel 的；`/resident/stop`、
`GET /resident/:id` 两者都认。`worker-supervisor` 自己容器里正好挂着这两份（都由
`scripts/derive-internal-tokens.sh` 派生，不是根）：kernel 的在 `/run/secrets/internal_token`，
agent-host 的在 `/run/secrets/internal_token_agent_host`——下面的示例按路由选其一，
`require('fs').readFileSync(...)` 现读现拼，不需要额外一步导出成 shell 变量。缺这个头、token 不对
或用错了调用方的凭证 → `401 {"error":{"code":"unauthorized",...}}`。

## 5. 拉起两个用户的入口容器

```bash
cd <CODE_DIR>
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token_agent_host','utf8').trim();
fetch('http://localhost:8081/resident/spawn', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
  body: JSON.stringify({workspaceId: 'ws-demo', principalId: 'demo-alice', handle: 'dummy-handle-alice'}),
}).then(r => r.text()).then(t => console.log(t))
"
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token_agent_host','utf8').trim();
fetch('http://localhost:8081/resident/spawn', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
  body: JSON.stringify({workspaceId: 'ws-demo', principalId: 'demo-bob', handle: 'dummy-handle-bob'}),
}).then(r => r.text()).then(t => console.log(t))
"
```

期望：两次都 `200`，`created:true`，各自不同的 `containerId`/`ip`，`restarts:0`。

```bash
docker ps --filter "label=nexttime.role=entry" --format 'table {{.Names}}\t{{.Status}}\t{{.RunningFor}}'
docker inspect nexttime-entry-demo-alice --format '{{.HostConfig.Runtime}}'
ls "${NEXTTIME_DATA}/workspaces"          # demo-alice/ demo-bob/ 各自独立
```

期望：两个容器都在跑，`Runtime` 为 `.env` 里 `WORKER_RUNTIME` 的值（`runsc` 或回退 `runc`）；
`workspaces/` 下各自一个目录。

## 6. 容器内验收（隔离、出网代理、只读根、pip）

```bash
docker exec nexttime-entry-demo-alice env | sort
```

期望：只有 `KERNEL_URL KERNEL_LLM_URL CAPABILITY_HANDLE WORKSPACE_ID NEXTTIME_MODE HTTP_PROXY
HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy HOME`（大小写代理变量
都设，见 §10 "httpoxy" 说明）加镜像自带的 `PIP_USER PYTHONUSERBASE PATH NODE_ENV` 等
——**没有任何 `*_API_KEY`**，也没有 supervisor 自己进程的其他 env（未继承宿主 env）。遗留 422（白名单启动）
起也没有 `PI_CODING_AGENT_DIR`：pi 的配置目录由 entrypoint.sh 在容器 `/tmp/pi-agent` 里建
（`docs/runbooks/pi-upgrade.md` §2.6）。
`CAPABILITY_HANDLE` 的值是固定标记 `source-bound`，不是 Handle：Handle 由 worker-supervisor 按容器
地址写进 `handle-bindings` 卷，内核与 llm-proxy 按来源取用（设计文档 I19）；env 里出现 JWT 形态
（`eyJ….eyJ….…`）的值即为异常，容器启动自检会以 `check=handle_env result=fail` 拒绝启动。
自检随后向内核问 `GET /api/source-binding`（返回绑在本容器地址上的容器 id，不含 Handle），确认
绑定指向自己（主机名是容器 id 的前缀）才启动 pi：`check=handle_binding result=ok`；20 秒内等不到
则 `result=fail reason=address_not_bound` 或 `reason=address_bound_to_another_container` 并退出。
后者说明有两个运行中的容器共用一个地址（拓扑不对），不要绕过。

白名单启动（遗留 422）：pi 只加载平台点名的系统提示、Skill 与扩展，工作区里的 `AGENTS.md`、`.pi/` 扩展、
`mcp.json` 等都不读（`docs/runbooks/pi-upgrade.md` §2.6）：

```bash
docker logs nexttime-entry-demo-alice 2>&1 | grep -E 'pi_resource_discovery|models_json'
docker inspect nexttime-entry-demo-alice --format '{{json .HostConfig.Binds}}'
# 只读挂载在 runsc 下写不穿：三条都应报 Read-only file system
docker exec nexttime-entry-demo-alice sh -c 'echo x >> /opt/nexttime/platform/system-prompt.md; touch /opt/nexttime/platform/x; ln -sf /tmp /opt/nexttime/platform/l'
```

期望：`nexttime-selfcheck check=models_json result=ok` 与
`nexttime-selfcheck check=pi_resource_discovery result=off system_prompt=<platform|default> skills=<n>`；
`Binds` 恰好三条：`.../workspaces/<principalId>:/workspace`、
`.../workspaces/.platform/principals/<principalId>:/opt/nexttime/platform:ro`、
`.../models/models.json:/opt/nexttime/models.json:ro`；写入探针三条都是 `Read-only file system`。
这几项只在本版 worker-supervisor 新建的容器上成立；升级前就在跑的入口容器下一轮对话时会被重建（容器没有
`nexttime.runtime-contract` label，或者不是本版的），之后再核。容器一启动就退出、日志是 `check=models_json result=fail
reason=empty_mount` 时，起它的 worker-supervisor 比镜像旧（没挂 `models.json`）：把 worker-supervisor 也升到同一版本。
worker-supervisor 返回 409
`runtime_image_incompatible` 时，活动镜像的 `ai.nexttime.runtime-contract` 不是本版的（遗留 422 之前构建的没有这个
label；S11 GO18a 遗留之前构建的是 2，本版是 3）：按 §2 用本版重建镜像，在运行层页把新镜像设为活动。

```bash
docker exec nexttime-entry-demo-alice curl -sS -o /dev/null -w '%{http_code}\n' https://example.com
docker exec nexttime-entry-demo-alice curl -m 3 -o /dev/null -w '%{http_code}\n' http://postgres:5432 || echo "denied (expected)"
# CGNAT (100.64.0.0/10, RFC 6598) as the "any internal address" example — deliberately not an
# RFC1918 literal, so this line doesn't trip CI's internal-IP-literal guard (.github/workflows/
# ci.yml); packages/egress-proxy/src/net-utils.ts denies this range exactly like RFC1918.
docker exec nexttime-entry-demo-alice curl -m 3 -o /dev/null -w '%{http_code}\n' http://100.64.0.1/ || echo "denied (expected)"
docker exec nexttime-entry-demo-alice sh -c 'pip install --user requests && python3 -c "import requests; print(requests.__version__)"'
docker exec nexttime-entry-demo-alice sh -c 'touch /workspace/ok && echo workspace-writable'
docker exec nexttime-entry-demo-alice sh -c 'touch /ok' && echo "UNEXPECTED: root fs writable" || echo "readonly root (expected)"
```

期望：`https://example.com` → `200`；`postgres:5432` 与 `100.64.0.1` 均拒绝（`403`，代理判定为
内部/私有地址）；`pip install --user` 成功；`/workspace/ok` 可写；`/ok` 失败（只读根）。

**若 `https://example.com` 不是 `200` 而是 `403`，且 `docker compose logs egress-proxy` 显示
`"reason":"private-address"`，这大概率是目标主机自己的网络的问题，不是这几个服务的 bug**——见
§10 "目标主机 DNS 会把公网域名解析成内网地址" 这条，S1.5a 主机验收时实测遇到过；换一个真正把
公网域名解析到公网地址的主机/网络再测一次。

**WorkerDefinition 的 `egressDeny`（入口与 Worker 两类都有）只匹配请求的主机名**：条目是精确主机名或 `.` 后缀
（不分大小写，`example.com` 同时挡 `a.example.com`），经 `worker-supervisor` 写进 `egress-sources.json` 里该来源
的 `deny`，由 `egress-proxy` 的 `decideEgress` 在其它判定之前检查。IP、CIDR、端口、路径、`host:port` 写进去不会命中
（一个字面 IP 只会匹配请求里同样写成该字面 IP 的目标，挡不住解析到它的域名）；挡内网段靠代理内置的私网判定，不靠这张
清单。命中时观测记录的 `reason` 是 `source-deny`。

## 7. `docker kill` 后重新 spawn

```bash
docker kill nexttime-entry-demo-alice
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token_agent_host','utf8').trim();
fetch('http://localhost:8081/resident/spawn', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
  body: JSON.stringify({workspaceId: 'ws-demo', principalId: 'demo-alice', handle: 'dummy-handle-alice'}),
}).then(r => r.text()).then(t => console.log(t))
"
```

期望：`created:true`，新的 `containerId`，`restarts:1`；`ls "${NEXTTIME_DATA}/workspaces/demo-alice"`
里此前写的 `ok` 文件还在（工作目录是真源，容器本身是缓存——设计文档 §7.2）。

## 8. 收尾

```bash
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token','utf8').trim();
fetch('http://localhost:8081/resident/stop', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
  body: JSON.stringify({principalId: 'demo-alice'}),
}).then(r => console.log(r.status))
"
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token','utf8').trim();
fetch('http://localhost:8081/resident/stop', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
  body: JSON.stringify({principalId: 'demo-bob'}),
}).then(r => console.log(r.status))
"
# 仅在验收前它们不在跑时才停：
docker compose stop worker-supervisor egress-proxy
git checkout main
```

## 9. 供下一个任务（agent-host 事件桥）参考的 supervisor API 契约

- `POST /resident/spawn` `{workspaceId, principalId, handle, kernelUrl?, llmUrl?}` →
  `{containerId, ip, status, created, restarts}`。幂等：已在跑则复用（`created:false`）。**要求**
  `Authorization: Bearer <agent-host 给 supervisor 的凭证>`（fix/runtime-hardening；R-03 起按路由
  只认对应调用方，见 §4 末"内部认证"），下同一组 `/resident/*`。
- `POST /resident/stop` `{principalId}` → `204`。**要求内部 token**。
- `GET /resident/:principalId` → `{principalId, containerId, ip, running, status, startedAt,
  restarts, lastTouchedAt}` 或 `404`。**要求内部 token**。
- `POST /resident/:principalId/touch` → `204`（刷新空闲计时）或 `404`。**要求内部 token**。
- `GET /healthz` → `{status:"ok"}`。不要求 token。
- **stdio 附着**：容器创建时 `OpenStdin:true, StdinOnce:false, Tty:false`（pi `--mode rpc` 走
  stdio 的 JSON-RPC）；本任务不提供附着端点——下一半用 Docker Engine API 的
  `POST /containers/{id}/attach?stream=1&stdin=1&stdout=1&stderr=1`（或 dockerode
  `container.attach({stream:true, stdin:true, stdout:true, stderr:true})`），`{id}` 取自
  `spawn`/`GET /resident/:principalId` 返回的 `containerId`。

## 10. 一次性 Task 模式（S2.8）

前置：§2 已构建 `nexttime-ai-worker-runtime` 镜像，`worker-supervisor` 已在跑（§4）。这里验证的是
`worker-supervisor` 自己那一半——容器 spec（挂载、env、labels、镜像 allowlist）、生命周期（spawn /
status / terminate / 超时 / 退休清理）——**不是**端到端"Worker 真的能干活"：`platform-extension` 的
`worker` 模式扩展是 S2.9 的交付物，还没实现，所以下面 spawn 出来的容器里 pi 大概率会因为扩展不认识
`NEXTTIME_MODE=worker` 而很快非零退出（`status` 从 `running` 很快变成 `failed`）——这是预期中的、
S2.9 之前的正常现象，不是本任务的 bug。因为这个原因，"docker inspect 看 env" 这一步要在 spawn 后
**立刻**做（容器一退出，`GET /task/:workerRunId` 或下一次周期性 `reap()`——至多 30 秒——就会把它
`docker rm` 掉）。

`taskId`/`workerRunId`/`workspaceId`/`onBehalfOf` 必须是 UUID（`TaskSpawnRequestSchema`，见 README
"POST /task/spawn"一节）——下面固定几个便于辨认的示例值：

```bash
cd <CODE_DIR>
TASK_ID=11111111-1111-1111-1111-111111111111
WORKER_RUN_ID=22222222-2222-2222-2222-222222222222
WORKSPACE_ID=33333333-3333-3333-3333-333333333333
ON_BEHALF_OF=44444444-4444-4444-4444-444444444444

docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token','utf8').trim();
fetch('http://localhost:8081/task/spawn', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
  body: JSON.stringify({
    taskId: '${TASK_ID}',
    workerRunId: '${WORKER_RUN_ID}',
    workspaceId: '${WORKSPACE_ID}',
    onBehalfOf: '${ON_BEHALF_OF}',
    capabilityHandle: 'dummy-worker-handle',
  }),
}).then(r => r.text()).then(t => console.log(t))
"
```

期望：`200 {containerId, ip, runtime}`——`runtime` 是 S11 W1a 起 supervisor 对这个容器上报的运行环境
（镜像引用、解析到的镜像 id、镜像上的 pi / 平台扩展版本标签、`models.json` 摘要），内核把它记进
WorkerRun 的运行指纹。**立刻**（不要先查 status）检查容器 spec：

```bash
docker inspect "nexttime-task-${WORKER_RUN_ID}" --format '{{range .Config.Env}}{{println .}}{{end}}' | sort
docker inspect "nexttime-task-${WORKER_RUN_ID}" --format '{{json .HostConfig.Binds}}'
docker inspect "nexttime-task-${WORKER_RUN_ID}" --format '{{json .Config.Labels}}'
docker inspect "nexttime-task-${WORKER_RUN_ID}" --format '{{.HostConfig.ReadonlyRootfs}} {{json .HostConfig.CapDrop}} {{json .HostConfig.SecurityOpt}}'
```

期望：env 恰好是 `KERNEL_URL KERNEL_LLM_URL CAPABILITY_HANDLE TASK_ID WORKSPACE_ID WORKER_RUN_ID
NEXTTIME_MODE HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy` 加镜像自带的
`PIP_USER PYTHONUSERBASE PATH NODE_ENV HOME` 等——**没有任何 `*_API_KEY`**，`CAPABILITY_HANDLE`
是标记 `source-bound`（同 §6，WorkerRun 的 Handle 按容器地址绑定），也没有
`PI_CODING_AGENT_DIR`（见 README"Spawn spec 关键决策"：pi 的配置目录归 entrypoint.sh）；
`Binds` 含 `.../workspaces/tasks/${TASK_ID}:/workspace`、只读的平台目录
`.../workspaces/.platform/tasks/${TASK_ID}:/opt/nexttime/platform:ro` 与只读的
`.../models.json:/opt/nexttime/models.json:ro`；`Labels` 含
`nexttime.role=worker`、`nexttime.task-id=${TASK_ID}`、`nexttime.worker-run-id=${WORKER_RUN_ID}`、
`nexttime.workspace-id=${WORKSPACE_ID}`；`ReadonlyRootfs=true`、`CapDrop=["ALL"]`、
`SecurityOpt=["no-new-privileges"]`。

**输入校验（server.ts 在 docker 客户端之前就拒绝，不会创建任何容器）**：

```bash
# 非 UUID / 路径穿越形状的 taskId -> 400，且从不到达 docker（对照上一步：容器数不变）
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token','utf8').trim();
fetch('http://localhost:8081/task/spawn', {
  method: 'POST', headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
  body: JSON.stringify({
    taskId: '../../pgdata', workerRunId: '${WORKER_RUN_ID}', workspaceId: '${WORKSPACE_ID}',
    onBehalfOf: '${ON_BEHALF_OF}', capabilityHandle: 'h',
  }),
}).then(r => console.log(r.status))
"

# 缺 Authorization（或 token 不对）-> 401，同样从不到达 docker（fix/runtime-hardening，lane-6
# review P1-3——历史上这里演示的是 skills[].hostPath 逃出 NEXTTIME_DATA -> 400；该字段本身已随
# 这次修复整个删除（S2.14 skillsInline 上线后一直是死代码），改成演示新加的内部 token 校验）
docker compose exec -T worker-supervisor node -e "
fetch('http://localhost:8081/task/spawn', {
  method: 'POST', headers: {'content-type': 'application/json'},
  body: JSON.stringify({
    taskId: '${TASK_ID}', workerRunId: '${WORKER_RUN_ID}', workspaceId: '${WORKSPACE_ID}',
    onBehalfOf: '${ON_BEHALF_OF}', capabilityHandle: 'h',
  }),
}).then(r => console.log(r.status))
"
docker ps -a --filter "name=nexttime-task-${WORKER_RUN_ID}" --format '{{.Names}}'   # 只有上面第一次成功 spawn 的那一个
```

期望：第一次 `400`，第二次 `401`；`docker ps -a` 里以 `nexttime-task-` 开头的容器数量没有因为这
两次请求而增加。

```bash
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token','utf8').trim();
fetch('http://localhost:8081/task/${WORKER_RUN_ID}', {headers: {authorization: 'Bearer ' + token}})
  .then(r => r.text()).then(t => console.log(t))
"
```

期望：`200`，`status` 是 `running`（若查询够快）或 `exited`/`failed`（S2.9 前的预期现象，见上）；
无论哪种，这次查询之后容器都已被 `docker rm`（`docker ps -a --filter name=nexttime-task-${WORKER_RUN_ID}`
应为空）——`/workspace` 本身没有被删，仍是 Task 的 artifact：

```bash
ls "${NEXTTIME_DATA}/workspaces/tasks/${TASK_ID}"   # 目录还在（entrypoint.sh 写入的 .pi/ 等）
```

`terminate`（无论容器此时是否还在跑，都应 `204`——已结束的 Task 上调用是幂等成功，不是错误；用一个
更长的 `timeoutSec` 重新 spawn 一次能提高"容器仍在跑时调用"的命中概率，但完整验证"杀掉一个真正还在
跑的 Worker"要等 S2.9 落地、pi 真的能在 `worker` 模式下跑起来之后）：

```bash
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token','utf8').trim();
fetch('http://localhost:8081/task/${WORKER_RUN_ID}/terminate', {method: 'POST', headers: {authorization: 'Bearer ' + token}})
  .then(r => console.log(r.status))
"
```

期望：`204`。非允许镜像应 `403`：

```bash
TASK_ID_2=55555555-5555-5555-5555-555555555555
WORKER_RUN_ID_2=66666666-6666-6666-6666-666666666666
docker compose exec -T worker-supervisor node -e "
const token = require('fs').readFileSync('/run/secrets/internal_token','utf8').trim();
fetch('http://localhost:8081/task/spawn', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
  body: JSON.stringify({
    taskId: '${TASK_ID_2}', workerRunId: '${WORKER_RUN_ID_2}', workspaceId: '${WORKSPACE_ID}',
    onBehalfOf: '${ON_BEHALF_OF}', capabilityHandle: 'h', image: 'some-unapproved-image',
  }),
}).then(r => console.log(r.status))
"
```

期望：`403`。收尾同 §8——`docker compose stop worker-supervisor egress-proxy`、
`rm -rf "${NEXTTIME_DATA}/workspaces/tasks/${TASK_ID}" "${NEXTTIME_DATA}/workspaces/tasks/${TASK_ID_2}"`
（验收产物，不需要保留）。

## 11. 已知偏离 / 待确认（PR 中一并说明）

- **纯 `HTTP_PROXY`（大写）对 plain `http://` 请求不可靠（主机验收才发现）**：`curl`（以及很多
  遵循同一惯例的 HTTP 客户端）出于历史上的 "httpoxy" CGI 环境变量注入漏洞规避考虑，plain
  `http://` 请求只认小写 `http_proxy`，大写 `HTTP_PROXY` 会被忽略——`HTTPS_PROXY` 没有这个问题
  （`https://` 两种大小写都认）。实测：容器内 `curl http://postgres:5432`（只设了大写）直接本地
  DNS 解析失败，从没走到代理；额外 export 小写 `http_proxy` 后才正确经代理拿到 `403`。修法：
  `spawn-spec.ts` 现在给每个入口容器同时注入大写与小写三对（`HTTP_PROXY`/`http_proxy`、
  `HTTPS_PROXY`/`https_proxy`、`NO_PROXY`/`no_proxy`）——这是本任务派发文字给的 env 清单之外的
  第二个必要追加项（第一个是 `WORKSPACE_ID`，见下）。
- **目标主机 DNS 会把公网域名解析成内网地址（主机验收才发现，不是本任务代码的 bug）**：S1.5a
  主机验收时，目标主机的 DNS 把 `example.com`、`google.com`、`github.com` 等公网域名统一解析成
  该主机自己网络里的一个内网段地址（这段地址本身是可达的、host 直接 curl 这些域名能拿到
  `200`——这台主机的网络看起来是靠 DNS 把公网域名指向一层内部网关/透明代理，再由那层转发到真正
  的公网，而不是普通的公网直连）；直连任何真正的公网 IP（如 `1.1.1.1`）反而超时。`egress-proxy`
  按 I10 的既定设计"代理自己解析域名，解析出的地址若落在 RFC1918/CGNAT/loopback 等私有段就拒绝
  （防 DNS rebinding）"——这段代理逻辑没有错，是它正确地把这台主机 DNS 解析出的私有段地址判定
  为"私有"并拒绝了（日志 `"reason":"private-address"`），所以从这几个入口容器里
  `curl https://example.com` 会拿到 `403` 而不是 `200`。这是**这台主机网络本身的特性**，不是
  `worker-runtime` / `worker-supervisor` / `egress-proxy` 的缺陷，也不在本任务所有权范围内可以
  修——放宽 `egress-proxy` 的私网判定会真的削弱 I10 的 DNS-rebinding 防护，不能为了适配这一台
  主机就做。留给主会话与后续任务判断：换一台网络更"标准"的主机验收，或者如果这确实是量产环境
  的常态网络拓扑，需要专门评审 I10 的私网判定策略该怎么和这类透明代理网络共存。
- **`worker-supervisor` 需要 `DOCKER_GID`（主机验收才发现；已被 fix/socket-proxy-and-backup-user
  取代，历史记录保留）**：`packages/worker-supervisor/Dockerfile` 是 R1 就有的、非本任务写的既有
  文件，以非 root uid 10001 运行；但目标主机 `/var/run/docker.sock` 是 `root:docker`（组 gid 因
  主机而异）660——两者原来对不上，容器一起来就 `EACCES` crash loop。当时修的位置是
  `docker-compose.yml` 的 `worker-supervisor.group_add: ["${DOCKER_GID:-999}"]`（`.env.example`
  新增 `DOCKER_GID` 占位符与说明），不是改 Dockerfile。**更新（fix/socket-proxy-and-backup-
  user）**：`worker-supervisor` 不再挂载 `/var/run/docker.sock`，`group_add`/`DOCKER_GID` 已从
  这个服务块整个删除——docker-compose.yml 现在经 `docker-socket-proxy`（`dockerapi` 网络）访问
  Engine API，这条 EACCES crash-loop 不可能再复现。`DOCKER_GID` 变量本身没有删（`gatekeeper-
  docker` 还在用），只是不再是这个服务的前置条件。
- **`.pi/agent` 必须由 supervisor 自己先建好，不能让 Docker 隐式建（主机验收才发现）**：
  bind-mount `models.json` 到 `/workspace/.pi/agent/models.json` 时，若 `.pi/agent` 目录还不
  存在，Docker（准备挂载点这一步本身以 root 跑）会以 root 身份建出 `.pi/`——entrypoint.sh 随后
  以 uid 10001 身份 `mkdir -p /workspace/.pi/sessions`（`.pi/` 的兄弟目录）就会 `Permission
  denied`，容器立刻退出（exitcode 1）。修法：`resident-service.ts` 的 `spawn()` 在起容器前，用
  自己的 uid（同样是 10001）先 `mkdirSync` 好 `<workspace>/.pi/agent`，这样 Docker 看到目标已
  存在、属主已经正确，不会再自己建。`host-paths.ts` 新增 `localPiAgentDir` 承载这个路径。
  **更新（遗留 422，白名单启动）**：`models.json` 不再挂进工作区，改挂 `/opt/nexttime/models.json`（镜像里预建的
  空文件作挂载点），工作区里也不再建 `.pi/agent`；同一条教训落到新的平台目录：supervisor 起容器前先以自己的
  uid `mkdirSync` 好 `${NEXTTIME_DATA}/workspaces/.platform/{principals,tasks}/<id>`（`host-paths.ts`
  `localPlatformDir`），不让 Docker 以 root 建出挂载源。
- **egress 登记失败不应该拖垮 spawn（主机验收才发现）**：目标主机上
  `${NEXTTIME_DATA}/config/egress-sources.json` 是 `root:root 644`（`scripts/host-env-init.sh`
  只把 `config/` 设成 world-**readable**，没有单独给这个后来才需要写的文件设属主/组）——非 root
  的 worker-supervisor 写它会 `EACCES`。这暴露了一个真实的健壮性缺口，不只是这台主机的权限问题：
  `resident-service.ts` 原来让这个失败直接冒泡成整个 `spawn`/`stop` 的 500，现在改成 best-effort
  （记警告日志、继续）——与平台其它 egress/用量上报模块的既有做法一致（`llm-proxy`、
  `egress-proxy` 自己的 reporter 都是排队重试、不阻塞调用方）。**主机侧仍需要**
  `chown 10001:10001 "${NEXTTIME_DATA}/config/egress-sources.json"`（或等价的组可写方案）egress
  登记才会真正生效——这条留给 `scripts/host-env-init.sh`（E2，不在本任务所有权范围）或主会话决定
  是否把这个文件也纳入它现有的 chown 列表（`workspaces/ artifacts/ caddy/`）。
- **`--system-prompt-file` 不存在**：pi 0.84.4 没有这个 flag（0.87.1 到 1.11.0 也没有）；用 `--system-prompt <path>`
  代替——`resource-loader.ts` 的 `resolvePromptInput` 在路径存在时按文件内容读取，效果等价。
- **`sessions/` 顶层目录已废弃（2026-09-02 决定）**：入口容器的 `--session-dir` 是
  `/workspace/.pi/sessions`（在 `workspaces/<uid>/` 内），一个用户只有一个挂载点（I15）。顶层
  `${NEXTTIME_DATA}/sessions`、kernel 的 `sessions:ro` 挂载、备份里的 `sessions/` 已随清理 PR 去掉；
  `scripts/host-bootstrap.sh` 不再创建它，已有主机上可以直接 `rmdir`（空目录）。将来若需要内核读
  会话 JSONL，走 `workspaces/*/.pi/sessions/` 的只读挂载。
- **`WORKSPACE_ID` 环境变量**：本任务派发文字给的"仅这些 env"清单没有 `WORKSPACE_ID`，但
  `@nexttime/platform-extension` 的 `index.ts`（`readRequiredEnv('WORKSPACE_ID')`）在缺它时
  直接抛错——不在本任务所有权范围内改动 platform-extension，因此 spawn spec 额外注入了
  `WORKSPACE_ID`（来自 spawn 请求体）。
- **`deploy/worker-runtime/` 而非 `worker-runtime/`**：设计文档 §10.1 的目录结构图把这个
  Dockerfile 放在仓库根 `worker-runtime/`；本任务派发文字明确给的路径是
  `deploy/worker-runtime/Dockerfile`，按派发文字执行，§10.1 未同步（只同步了 §10.2 的 compose
  片段，按任务所有权范围）。
- **S2.8：Task 状态四态划分是本次实现的显式假设，非任务原文逐字给出**：`running -> exited |
  terminated | failed`——`terminated` 是本服务主动结束的（显式 `terminate` 或超时 reaper），不看
  退出码；其余按 Docker 退出码分类（`0` → `exited`，非 0 → `failed`）。理由与借鉴对象见
  `packages/worker-supervisor/src/task-service.ts` 模块注释与该包 README。
- **S2.8：Task 模式 env 清单没有 `PI_CODING_AGENT_DIR`/`HOME`，且这是刻意的，不是遗漏**：对照
  `D:\NextTime AI\pi-0.84.4`（参考项目，未拷入本仓库）的 `packages/coding-agent/src/config.ts`
  验证，pi 未设 `PI_CODING_AGENT_DIR` 时的默认值是 `join(homedir(), '.pi', 'agent')`；
  `homedir()` 读 `HOME`，而 `HOME=/workspace` 已经烘焙在 `deploy/worker-runtime/Dockerfile`
  镜像层（`ENV HOME=/workspace`），不受本包 `Env` 数组影响——默认值因此恰好落在
  `host-paths.ts` `taskWorkspacePaths` 挂载 `models.json`/skills 的同一路径，不需要重复设置。
  **更新（遗留 422）**：两种模式都不再设 `PI_CODING_AGENT_DIR`，entrypoint.sh 把它指向每次启动重建的
  `/tmp/pi-agent`，`models.json` 与 Skill 也不再落在工作区里（见上一条与下一条）。
- **S2.8：skills 挂载目标目录已对照 pi 源码验证，不是派发文字给的兜底猜测**：对照同一参考项目的
  `packages/coding-agent/src/core/skills.ts` `loadSkills`（`join(resolvedAgentDir, 'skills')`），
  `/workspace/.pi/agent/skills/<name>` 就是 pi 0.84.4 的默认全局 skills 目录，非猜测的兜底路径
  （`config.ts` 默认 agent dir 与 skills 目录在 0.87.1、0.99.2、1.1.0、1.11.0 的 `dist/` 里均未变）。
  **更新（遗留 422）**：不再依赖 pi 的默认目录。Skill 写到工作区之外的
  `${NEXTTIME_DATA}/workspaces/.platform/tasks/<taskId>/skills/<name>/`，只读挂到
  `/opt/nexttime/platform`，entrypoint.sh 以 `--skill /opt/nexttime/platform/skills` 显式加载，`--no-skills`
  关掉其余发现。
- **S2.8：`no-new-privileges` 加在 `docker-client.ts` 共享的 `createAndStart` 里，同时影响 resident
  模式**：派发文字把它列为 Task 模式的容器 flag，但 `--read-only`/`--cap-drop ALL`/tmpfs `/tmp`
  这几项本来就是这个共享函数无条件加给所有容器的（不是每个 spec 各自的字段）——按同一模式加
  `SecurityOpt:['no-new-privileges']`，比在 `ContainerSpec` 上加一个只有 Task 用的布尔字段更一致，
  代价是 resident 模式的入口容器现在也会带这个 flag。这是纯粹的加固（两种模式都已经以非 root 运行，
  `no-new-privileges` 只挡 setuid/setgid 提权，两者都不依赖），不改变任何已测行为，本 PR 未把它做成
  可关闭的选项。
- **S2.8：`WORKER_IMAGE_ALLOWLIST` 是追加式，不是替换式**：设默认值以外的允许镜像列表时，默认
  `WORKER_IMAGE` 始终保留在 allowlist 里——不会因为设置了这个变量就意外把默认镜像也挡在外面。
  派发文字本身没有明确这一点，属于本次实现做出的、偏保守的工程判断。
- **S2.8：`reconcile()`、周期性 `reap()`、工作目录退休 sweep 是任务原文未逐字要求、本次主动补上的
  健壮性机制**：`reconcile()`（supervisor 重启后按 label 重新登记仍在跑的 Worker 容器）参照
  resident 模式已有的同名机制；`reap()`（超时踢除 + 发现自然退出）与 sweep（清理过期工作目录）是
  "Lifecycle" 那段落描述的行为落地成的具体机制，细节（各自的轮询周期、`docker.remove` 失败时的
  best-effort 处理）都是本次实现的选择，不是照抄任务原文的字面步骤。
- **S2.8：Task 模式容器目前大概率很快非零退出**：`platform-extension` 的 `worker` 模式扩展是 S2.9
  的交付物，还没实现——`NEXTTIME_MODE=worker` 启动的容器里 pi 大概率因为扩展不认识这个模式而很快
  退出。本任务只交付 `worker-supervisor` 这一半（容器 spec、生命周期、状态机、注册表），不含端到端
  "Worker 真的能干活"的验证，见本文档 §10 开头的说明。
- **S2.8：`(worker_run_id, container_id, ip)` 的"注册"就是登记表 + egress 来源映射，没有单独的查询
  端点**：派发文字"注册 (worker_run_id, container_id, ip) 供 gateway 来源绑定与出网代理解析"里的
  "出网代理解析"就是 `worker:<workspaceId>:<workerRunId>` 写入 `SOURCE_MAP_FILE`（egress-proxy 直接
  用得上）；"gateway 来源绑定"目前只能通过 `GET /task/:workerRunId` 拿到 `containerId`/`ip`——没有
  另开一个按 `containerId` 或 `ip` 反查的端点，因为派发文字与 S2.7/S2.9 都没有提出这个查询方向的
  具体需求；如果 S2.7 的 gateway 侧确实需要按来源 IP 反查 `workerRunId`（例如做门的来源校验），
  留给那个任务评估是否需要在这里加一个索引，而不是这里预先猜测接口形状。
- **S2.8 PR review 追加：`taskId`/`workerRunId`/`workspaceId`/`onBehalfOf` 收紧为 UUID，
  `skills[].hostPath` 限定在 `${NEXTTIME_DATA}/` 之下**（PR #35 首版遗漏，review 后补上）：首版
  `TaskSpawnRequestSchema` 这四个字段只做了 `min(1)`——`taskId` 是 bind-mount 的 host 路径片段，
  `workerRunId` 是容器名，一个 `../../pgdata` 形状的 `taskId` 就能把宿主机上任意目录挂进 Worker
  容器；`skills[].hostPath` 同理完全不受限，能把 `/var/run/docker.sock`、`/etc` 之类路径只读挂进
  容器。修法：四个 id 字段改用 `z.string().uuid()`（`config.ts` `idClaim`——这不是新发明的规则，
  是平台其它地方本来就在用的既有约定，见 `packages/shared/src/handle-token.ts` `uuidClaim`、
  `packages/kernel/src/governance/llm-usage/service.ts`；resident 模式自己的
  `SpawnRequestSchema`/`StopRequestSchema` 与 `/resident/:principalId` 路径参数当时仍是 `min(1)`，
  已在紧随其后的改动里收紧为同一条规则——`config.ts` `IdClaimSchema`，非 UUID 一律 `400`）；`skills[].hostPath` 新增 `isSkillHostPathAllowed`（同
  `isImageAllowed` 的写法——纯函数 + `server.ts` 在 `/task/spawn` 里对每个 skill 调用，不满足就
  `400`，不落到 docker 客户端）：要求绝对路径，且经 `path.posix.normalize` 之后落在
  `${config.nextTimeData}/` 之下。本文档 §10 的验证步骤已同步更新为 UUID 形式的示例值，并加了两条
  新的"入参校验"步骤。
  **后续更新（fix/runtime-hardening，lane-6 review P1-3，2026-09）：`skills[].hostPath` 连同
  `isSkillHostPathAllowed`、`TaskSkillSchema`、`TaskSkillMount` 整个删除，不再是"收紧允许路径"，
  而是彻底删掉这个 API——S2.14 上线 `skillsInline`（按内容写盘，不是 bind mount）之后，这条
  host-path 路径在这个代码库里从未被任何调用方真正发送过（kernel 的 `application/task/spawn.ts`
  只发 `skillsInline`），却仍然把整个 `${NEXTTIME_DATA}/` 当作允许挂载的根——包括
  `secrets/handle.key`（Handle 签名私钥，0640 组 10001，Worker uid 可读）。同一次修复还给
  `POST /task/spawn` 与全部 `/resident/*` 加上了内部 token 认证（见本文档 §4"内部认证"、§9），
  两处合起来才是完整的 P1-3 修复——本文档 §10 的示例已同步移除 `skills[]` 相关内容并加上 token。

## 12. `invoke_worker` 经 `/api/cap`（S2.7 host 验收）

前置：§10 已验证的 `worker-supervisor` Task 模式在跑；`kernel` 容器已起（`docker compose up -d
kernel`），`SUPERVISOR_URL` 已在其 environment 里指向 `worker-supervisor:8081`（docker-compose.yml
kernel 服务块，S2.7 新增）。本节验证的是 `invoke_worker` 自己那一半——I18 配额检查、子 Handle 铸造、
调用 `worker-supervisor` 的 `/task/spawn`、Task/WorkerRun 落库——**不是**端到端"Worker 真的能干活并
写回结果"：从一轮对话真正拉起 Task 是 S2.9 的交付物（`platform-extension` 的 `worker` 模式扩展、
`task/result.ts` 的结果契约都还没实现），所以下面 spawn 出来的容器大概率会像 §10 一样很快非零退出或
清净退出但从不上报结果——kernel 侧的 reaper（默认 30 秒一次，`TASK_REAPER_INTERVAL_MS`）会据此把
Task 标为 `failed: no_result`。**这是 S2.9 落地前的预期现象，不是本任务的 bug**——验证到这一步（Task
行、WorkerRun 行、`worker-supervisor` 确实起了一个容器）就是本节的验收终点。

### 12.1 准备一个 workspace、owner、已发布的 worker 定义

```bash
cd <CODE_DIR>
docker compose exec -T kernel node dist/cli/bootstrap.js create-workspace \
  --name "s2-7-host-check" --owner "owner"
# 输出一次性打印 owner 的 API key（仅这一次可见，只存 hash）——记下来：
#   PASS create-workspace workspace=<uuid> owner=<uuid> key=<owner-api-key>
```

用打印出的 `workspace`/`key` 发布一个最小的 `kind='worker'` 定义（human 通道，owner 的 API key；
`propose_worker_definition`/`publish_worker_definition` 都是 S2.6 已交付的 human-only capability）：

```bash
OWNER_KEY=<owner-api-key>

DEFINITION_ID=$(docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/propose_worker_definition', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({
    kind: 'worker',
    definition: { systemPrompt: 'You are ops-runner.', name: 'ops-runner' },
  }),
}).then(r => r.json()).then(b => console.log(b.result.id))
")

docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/publish_worker_definition', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ definitionId: '${DEFINITION_ID}', version: 1 }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b)))
"
```

期望：`{"ok":true,"result":{"id":"...","version":1,"status":"published",...}}`。

### 12.2 `invoke_worker` — human/owner 通道（无 Handle 可衰减，"unconstrained" 路径）

```bash
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/invoke_worker', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ definitionId: '${DEFINITION_ID}', version: 1, input: {}, wait: false }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
```

期望：`{"ok":true,"result":{"taskId":"...","workerRunId":"...","status":"running"}}`。立刻核对：

```bash
# tasks / worker_runs 落库（数据库连接见 §0 或 docs/private/ 的 DATABASE_URL）
psql "$DATABASE_URL" -c "select id, status, worker_definition_id, duration_limit_sec, token_budget from tasks order by created_at desc limit 1;"
psql "$DATABASE_URL" -c "select id, status, depth, attempt, container_id, session_id from worker_runs order by started_at desc limit 1;"

# worker-supervisor 确实起了一个容器（同 §10 的核对方式）
WORKER_RUN_ID=<上面 worker_runs.id>
docker inspect "nexttime-task-${WORKER_RUN_ID}" --format '{{.State.Status}}'
```

期望：`tasks.status` 为 `running`（若已经过了 reaper 一轮，可能已变成 `failed`，`failure_reason` 为
`no_result`——见本节开头说明，这是预期的）；`worker_runs.status` 为 `running`（或
`terminated`，同理）；`worker_runs.container_id` 非空且对应一个真实存在过的容器。数分钟后（视
`TASK_WORKDIR_RETENTION_HOURS`/`reap()` 节奏）重新查询，应能看到 `tasks.status = 'failed'`、
`tasks.failure_reason = 'no_result'`。

### 12.3 入口 Handle 请求 execute 被拒（S2.7 acceptance，无需真实 Gatekeeper）

发布第二个 worker 定义，声明它需要 execute 类能力（此时还没有真实 Gatekeeper——S2.4/S2.5 未落地——但
这条校验发生在铸造子 Handle 阶段，不需要真的门存在）：

```bash
EXECUTE_DEFINITION_ID=$(docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/propose_worker_definition', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({
    kind: 'worker',
    definition: {
      systemPrompt: 'You need real gate access.',
      capabilities: ['<gate>.<op>:execute'],
      gates: ['gk-not-connected-yet'],
    },
  }),
}).then(r => r.json()).then(b => console.log(b.result.id))
")
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/publish_worker_definition', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ definitionId: '${EXECUTE_DEFINITION_ID}', version: 1 }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b)))
"
```

用一个**非 owner**的 human principal（`add-principal --role member`）调用 `invoke_worker`
对这个定义——human 非 owner 通道解析为空 scope（`EMPTY_CAPABILITY_SCOPE`），对 execute 类需求同样
拒绝：

```bash
docker compose exec -T kernel node dist/cli/bootstrap.js add-principal \
  --workspace <workspace-uuid> --name "member" --role member
# 记下打印的 key=<member-api-key>

MEMBER_KEY=<member-api-key>
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/invoke_worker', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${MEMBER_KEY}'},
  body: JSON.stringify({ definitionId: '${EXECUTE_DEFINITION_ID}', version: 1, input: {}, wait: false }),
}).then(r => r.text()).then(t => console.log(t))
"
```

期望：HTTP `403`，`{"ok":false,"error":{"code":"attenuation_denied","message":"...execute-class capability \"<gate>.<op>:execute\"..."}}`——`interfaces/http/capability-route.ts` 的
`InvokeWorkerAttenuationError` 映射（`application/task/handle-mint.ts`）。`tasks` 表不应新增一行
针对这次调用（S2.7 把这项检查挪到了 Task 创建之前——见 `invoke.ts` 模块注释）。

### 12.4 已知偏离

- `find_workers`/`find_operations`/`find_procedures`、`waiting_approval` 路由、budget 80%/100%
  这几条验收在 §S2.7 的 kernel 单元/集成测试（`application/task/*.test.ts`，DB-gated）里覆盖，
  没有在本节重复写成主机 curl 步骤——它们不涉及容器/主机专属行为，跑一次 CI 的 Postgres service
  即可验证，重复在主机上手工验证价值有限。
- 一次真正端到端"Worker 干活并写回结果"的主机验收留给 S2.9 落地后补充到本文件。

## 13. S2.9 之后：Task 完成并写回结果

前置：§12 已验证 `invoke_worker` 能落一行 `tasks`/`worker_runs`；本节验证的是 S2.9 补上的那一段——
Worker 容器里的 `platform-extension` `worker` 模式真的跑起来、报了结果、Task 从 `running` 变成
`completed`、`tasks.result.summary` 非空。

### 13.1 发一个会调用 `report_result` 的 worker 定义

```bash
OWNER_KEY=<owner-api-key>   # §12.1 已经有

REPORT_DEFINITION_ID=$(docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/propose_worker_definition', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({
    kind: 'worker',
    definition: {
      systemPrompt: 'You are ops-runner. Immediately call report_result with summary \"pong\" and stop.',
      name: 'ops-runner-report-smoke',
    },
  }),
}).then(r => r.json()).then(b => console.log(b.result.id))
")
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/publish_worker_definition', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ definitionId: '${REPORT_DEFINITION_ID}', version: 1 }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b)))
"
```

### 13.2 `invoke_worker(wait: true)`

```bash
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/invoke_worker', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ definitionId: '${REPORT_DEFINITION_ID}', version: 1, input: {}, wait: true, timeout: 60 }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
```

期望：`{"ok":true,"result":{"taskId":"...","workerRunId":"...","status":"completed","result":
{"summary":"...", "factIds":[...], ...}}}`。核对：

```bash
psql "$DATABASE_URL" -c "select status, result from tasks where id = '<taskId>';"
```

`status` 为 `completed`，`result->>'summary'` 非空。

**已知限制（如实记录，不是"应该修但没修"）**：`deploy/fake-llm`（S1.5b 交付，本任务未改动）的
`TOOL_TRIGGER_WORD` 硬编码只认 `search` 这一个词，不理解系统提示里的"call report_result"这句话
——用 fake-llm 时，Worker 的第一轮回复只是把提示文本原样 echo 回来，模型从未真正调用
`report_result` 工具；`worker.ts` 的 `agent_settled` 兜底路径（没有显式 `report_result` 调用时，
用最后一句 assistant 文本合成一个空列表契约）接手，`result.summary` 因此会是 fake-llm 的 echo 文本
（形如 `"echo: ..."`），不会字面等于 `"pong"`。这条兜底路径与模型真的调用 `report_result` 走的是
内核侧完全相同的写入逻辑（同一个 `report_task_result` capability），所以本节的验收终点——Task
完成、`tasks.result` 非空——同样成立；如果需要验证模型**主动**调用 `report_result`（而非兜底），
接一个真实 provider（经 `llm-proxy`，`config/llm-providers.yaml`）比给 `fake-llm` 加第二个触发词
更贴近真实使用路径，留给需要这一步验证的人自行决定。

### 13.3 `explain` 到该 WorkerRun

```bash
FACT_ID=<上一步 result.factIds 里任意一个，若 factsToAssert 为空则跳过本步>
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/explain', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ nodeId: '${FACT_ID}' }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
```

期望：`result.fact.epistemicStatus` 为 `"inferred"`，`result.activity.kind` 为 `"worker_result"`，
`result.activity.metadata.workerRunId` 等于上面拿到的 `workerRunId`。

## 14. S2.14 之后：发布一个 Skill，挂进 Worker 容器

前置：§13 已验证 `invoke_worker(wait: true)` 能跑完一个 Worker 并写回结果。本节验证的是 S2.14 补上
的那一段——发布一个 Skill、在 WorkerDefinition 的 `skills` 里引用它、`invoke_worker` 之后容器内确实
能读到 `/opt/nexttime/platform/skills/<name>/SKILL.md`（遗留 422 之前是 `/workspace/.pi/agent/skills/<name>/SKILL.md`；
不是一次内核内部的单元测试，是真的进容器里看）。

### 14.1 提议并发布一个 Skill

```bash
OWNER_KEY=<owner-api-key>   # §12.1 已经有

read -r SKILL_ID SKILL_DRAFT_DIGEST < <(docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/propose_skill', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({
    skill: {
      name: 'host-smoke-skill',
      description: 'A minimal Skill used only to verify S2.14 container mounting on this host.',
      markdown: 'When asked, say hello.',
    },
  }),
}).then(r => r.json()).then(b => console.log(b.result.id, b.result.draftDigest))
")
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/publish_skill', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ skillId: '${SKILL_ID}', version: 1, draftDigest: '${SKILL_DRAFT_DIGEST}' }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b)))
"
```

期望：第二条调用返回 `{"ok":true, "result":{"status":"published", ...}}`。`version` 是所审的版本
（新提议的 Skill 总是 v1）：同一 Skill 下之后又有了更新的版本时，发布返回 409 `version_changed`，
什么都不发布（遗留 300）。`draftDigest` 是所审内容的摘要，提议的结果里带着：这一版草稿被丢弃、
又在同一版本号下提议了另一份时，发布返回 409 `draft_changed`，同样什么都不发布。

### 14.2 发布一个引用该 Skill 的 WorkerDefinition

```bash
SKILL_WORKER_DEFINITION_ID=$(docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/propose_worker_definition', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({
    kind: 'worker',
    definition: {
      systemPrompt: 'You are ops-runner. Immediately call report_result with summary \"pong\" and stop.',
      name: 'ops-runner-skill-mount-smoke',
      skills: ['host-smoke-skill'],
    },
  }),
}).then(r => r.json()).then(b => console.log(b.result.id))
")
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/publish_worker_definition', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ definitionId: '${SKILL_WORKER_DEFINITION_ID}', version: 1 }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b)))
"
```

`skills: ['host-smoke-skill']` 引用的是 §14.1 那个 Skill 的**名字**（`resolvePublishedSkills`，
`application/worker/skills.ts`，按 id 或 name 解析，两者都行——这里用 name 是因为它比 UUID 好读）。

### 14.3 `invoke_worker`，容器还在跑的窗口内核对挂载

`skillsInline` 是 spawn 时一次性写进 Task 工作目录的（不是持续存在的 bind mount），容器退出后
`worker-supervisor` 仍会保留该工作目录一段时间（`TASK_WORKDIR_RETENTION_HOURS`，默认 72 小时）—— 核
对可以在 spawn 之后随时做，不必卡着容器还在跑的那几秒：

```bash
docker compose exec -T kernel node -e "
fetch('http://localhost:8080/api/cap/invoke_worker', {
  method: 'POST',
  headers: {'content-type': 'application/json', authorization: 'Bearer ${OWNER_KEY}'},
  body: JSON.stringify({ definitionId: '${SKILL_WORKER_DEFINITION_ID}', version: 1, input: {}, wait: true, timeout: 60 }),
}).then(r => r.json()).then(b => console.log(JSON.stringify(b, null, 2)))
"
```

记下返回里的 `taskId`，然后在宿主机上直接看 supervisor 写下的文件（走 `${NEXTTIME_DATA}`，不是
`docker exec` 进容器——容器这时可能已经退出了）：

```bash
cat "${NEXTTIME_DATA}/workspaces/.platform/tasks/<taskId>/skills/host-smoke-skill/SKILL.md"
```

期望：文件存在，内容形如：

```markdown
---
name: host-smoke-skill
description: A minimal Skill used only to verify S2.14 container mounting on this host.
---

When asked, say hello.
```

（`name`/`description` 由 `renderSkillMarkdownFile` 用 `yaml` 库序列化生成，不是字面拼接字符串
——如果 §14.1 填的 description 里有冒号或引号，输出会带 YAML 引号，属于正常。）

若容器仍在跑（spawn 到 timeout 之间的窗口内），也可以直接进容器核对同一个文件（容器内路径）：

```bash
CONTAINER=nexttime-task-<workerRunId>   # workerRunId 来自上一步返回的 JSON
docker exec "$CONTAINER" cat /opt/nexttime/platform/skills/host-smoke-skill/SKILL.md
```

### 14.4 已知限制

同 §13 的 `TOOL_TRIGGER_WORD` 限制——`fake-llm` 不理解系统提示里的指令，Worker 大概率走
`agent_settled` 的兜底路径而不是模型真的读了这个 Skill 并照做；本节验证的是**挂载机制本身**（文件
确实出现在容器能看到的路径上），不是"模型用上了这个 Skill"，后者需要接一个真实 provider。

## 15. `feat/egress-docker-events` 之后：事件驱动的 egress 来源反注册

前置：§4 已起 `egress-proxy`/`worker-supervisor`（这次改动之后，`docker-socket-proxy` 的 `EVENTS`
flag 应为 `1`——docker-compose.yml 该服务块，非本任务所有权范围内的改动不应把它改回 `0`）。本节验证
的是：常驻入口容器/Task 容器被 `docker kill` 后，`SOURCE_MAP_FILE` 里对应的 egress 来源登记条目在
约 1 秒内消失（不必等下一次 `sweepIdle()`/`reap()` 轮询），且 `worker-supervisor` 自己的日志里能看
到这条事件驱动路径留下的一行结构化日志。本机没有 Docker，以下步骤未在本机跑过（同本文档其余各节的
一贯说明）——按下面的命令在目标主机上跑。

### 15.1 事件驱动路径本身（常驻容器）

```bash
cd <CODE_DIR>
docker compose logs docker-socket-proxy | tail -20   # 期望：无 EVENTS 相关的拒绝/报错
```

按 §5 起一个常驻容器（或复用已经在跑的 `demo-alice`），记下返回的 `containerId`/`ip`：

```bash
cat "${NEXTTIME_DATA}/config/egress-sources.json"   # 期望：能看到 <ip>: {"sourceId":"entry:..."}
docker kill nexttime-entry-demo-alice
sleep 1
cat "${NEXTTIME_DATA}/config/egress-sources.json"   # 期望：上面那条 <ip> 的 key 已经消失
docker compose logs worker-supervisor --since 10s | grep "docker event"
```

期望最后一条命令能看到一行形如
`{"level":"info","msg":"resident container exited (docker event)","principalId":"demo-alice",...}`
的 JSON 日志——这是 `resident-service.ts` `notifyContainerExited` 打的那一行，证明反注册是被 Docker
事件流触发的，不是等下一次 `sweepIdle()`（默认 `ENTRY_IDLE_TIMEOUT_MS=30` 分钟，`sleep 1` 这个时间
窗口内不可能是它起的作用）。

用 `docker compose exec -T worker-supervisor node -e "..."` 重新 `POST /resident/spawn`
`demo-alice`（同 §5/§7 的写法）能验证服务本身没有受影响——`created:true`，`restarts` 比 kill 前加 1。

### 15.2 事件驱动路径本身（Task 容器）

按 §10 起一个 Task（`WORKER_RUN_ID` 取自那次 spawn 返回值），**在它自己因为 S2.9 之前的预期现象
（§10 开头说明）自然退出之前**手动 kill 一次以确定性地触发这条路径：

```bash
docker kill "nexttime-task-${WORKER_RUN_ID}"
sleep 1
cat "${NEXTTIME_DATA}/config/egress-sources.json" | grep "${WORKER_RUN_ID}" || echo "条目已消失（预期）"
docker ps -a --filter "name=nexttime-task-${WORKER_RUN_ID}" --format '{{.Names}}'   # 期望：空——容器已被 docker rm
docker compose logs worker-supervisor --since 10s | grep "docker event"
```

期望能看到一行 `{"level":"info","msg":"task container exited (docker event)","workerRunId":"...",...}`
——比等 `reap()` 下一轮（默认 `TASK_REAP_INTERVAL_MS=10s`）更快看到容器被清理和 egress 条目消失。

### 15.3 回滚验证：把 `EVENTS` 改回 `0`，确认周期性兜底（`reap()`/`sweepIdle()`）仍然覆盖

```bash
cd <CODE_DIR>
# docker-compose.yml：把 docker-socket-proxy 服务块的 EVENTS 从 "1" 改回 "0"（仅此一行）
docker compose up -d docker-socket-proxy
docker compose restart worker-supervisor
sleep 2
docker compose logs worker-supervisor --since 30s | grep "docker events subscription could not be established"
```

期望：**恰好一行**这样的 warn 日志（`docker-events.ts` 的"只警告一次"设计——之后仍在后台按退避重试，
不会反复刷屏），且 `worker-supervisor` 进程没有崩溃、`GET /healthz` 仍然 `200`（同 §4 的检查方式）。

再重复一次 §15.1 的 `docker kill` + 立即 `cat egress-sources.json`：这次预期条目**不会**在 1 秒内消
失（事件流建不起来，走不到这条快路径）；等到下一次 `sweepIdle()`/该 principal 的下一次 `spawn()`
（resident 模式的既有崩溃检测路径）或 `reap()` 下一轮（Task 模式，默认 10 秒），条目最终还是会被摘
除——这就是"回滚 = 把 EVENTS 设回 0，reaper 仍然覆盖"这条设计承诺的验证点：事件驱动路径只是把这个
本来就存在的清理动作提前，从不是这个清理动作唯一的实现。验证完记得把 `EVENTS` 改回 `1`
并 `docker compose up -d docker-socket-proxy && docker compose restart worker-supervisor`，恢复到
本节开头的前置状态，不要把这个临时回滚状态留在工作目录里。

### 15.4 已知限制

- 本机没有 Docker，§15.1–§15.3 均未在本机实跑过——按代码逻辑与 `docker-events.test.ts`/
  `resident-service.test.ts`/`task-service.test.ts` 的单元测试推导写出，需要在目标主机上补一次真实
  验收记录（同本文档其余各节的一贯做法）。
- `docker-socket-proxy` 的 `EVENTS` flag 语义（`GET /events` 是否确实被这个开关单独门控）来自
  docker-compose.yml 该服务块自己的既有注释——"Flags (haproxy.cfg verified line-by-line against the
  v0.5.0 tag)"这句话是首次接入这个代理时对全部 flag 的一次性审计，`EVENTS` 当时就在审计范围内（只
  是被显式设成 `0`）；本次改动只把值从 `0` 改成 `1`，flag 本身的语义没有变过，因此没有为这次改动
  重新单独跑一次 `gh api`/读源码核对——如果 v0.5.0 之后升级过镜像版本，应该重新走一次那条审计。

## 16. 已接受风险：`runsc --network=host`

- **现状**：目标主机上 `runsc` 运行时的参数含 `--network=host`（主机 `/etc/docker/daemon.json` 的
  `runtimes.runsc.runtimeArgs`，不在仓库里）。原因是 Docker 用户自定义网络的内嵌 DNS
  （`127.0.0.11`）：在 gVisor 默认的用户态网络栈（netstack）下，入口容器与 Worker 解析不到
  `egress-proxy` 等服务名。
- **代价**：`--network=host` 让 gVisor 的网络层直接走宿主内核网络栈，不再经 netstack，所以网络相关
  系统调用会暴露宿主内核攻击面，隔离弱于 gVisor 默认配置。容器仍在 Docker 给它的网络命名空间和
  `workers` 网络里，这个选项不等于 `docker run --network host`。
- **补偿控制**：出网白名单仍然有效。`workers` 网络不直连外网，所有出站都必须经 `egress-proxy`；
  `egress-proxy` 只放行在 `config/egress-sources.json` 里登记过的来源，未登记一律按
  unknown-source 拒绝（§4、§15）。这一条依赖 `EGRESS_DENY_UNKNOWN_SOURCE=1`（compose 默认值；
  `.env` 里设成 `0` 会放行未登记来源，补偿控制随之失效，不要这样设）。该文件的属主由 `host-env-init.sh` / `apply-release.sh` 保证
  （v0.43.0 起）。
- **与来源绑定的关系**（设计文档 I19）：内核与 llm-proxy 按对端地址认 Handle，前提是每个容器在
  `workers` 网络上有自己的地址。`--network=host` 只换掉 gVisor 的网络实现，套接字仍建在 Docker 给
  该容器的网络命名空间里，对端看到的是容器自己的 `workers` 地址（egress-proxy 按来源地址归因也依赖
  同一点）。S1 的 `env-source-binding` 在这个运行时下逐容器核对：地址互不相同、绑定文件与内核都把
  地址指回该容器。原始套接字双重关闭：容器 `CapDrop ALL`，runsc 的 `--net-raw` 默认关（会去掉
  `CAP_NET_RAW`），所以容器发不出伪造源地址或 ARP 的包。若改成 `docker run --network host`，
  容器拿不到 `workers` 地址，worker-supervisor 绑定失败、spawn 失败，内核与 llm-proxy 也不会按回环
  或宿主地址认任何绑定——不可用，但不会放行。
- **决定**：维护者 victor，2026-10-08，保持现状，作为已接受风险。不改运行时配置。
- **重新评估的时机**：gVisor netstack 能解析内嵌 DNS（升级 gVisor 后复测），或者改为给容器显式配置
  DNS 或服务地址、不再依赖内嵌 DNS 时，去掉 `--network=host`，并把本节改为已关闭。

## 17. S11 GO14 之后：目标步骤之间的文件

同一个目标里，计划条目可以在 `filesFrom` 里点名它依赖的上游步骤；那一步的 Worker 留在 `/workspace/out`
的文件以只读挂载到后一步容器的 `/upstream/<步骤>`。机制与检查见 `packages/worker-supervisor/README.md`
「步骤间文件」一节，验收见 `docs/runbooks/host-accept-s2.md` 的 `s14-*`。主机上没有新目录：`out/` 在已有
的 Task 工作目录里，`owner.json` 在已有的 Task 平台目录里。

### 17.1 占盘

没结束（`running`、`paused`、`verifying`）的目标里，每个已成功步骤被接受的那次尝试的两个 Task 目录，由
内核每小时续租一次（`POST /task-dirs/keep` 刷新 mtime），退休清理不删；目标结束后不再续租，再过一个
`TASK_WORKDIR_RETENTION_HOURS`（默认 72 小时）被清掉。所以一个长期暂停的目标会一直占着它已成功步骤的
目录。不只是 `filesFrom` 点名的步骤：修订后新加的步骤也可能读很早以前结束的步骤（只续租被点名的目录是
遗留项）。`TASK_WORKDIR_RETENTION_HOURS` 至少 2，更小时 worker-supervisor 不启动。

哪些目标在占用（只读）：

```bash
docker compose exec -T postgres psql -U nexttime -d nexttime -c \
  "select g.workspace_id, g.id as goal_run_id, g.status, g.updated_at, count(*) as kept_tasks \
     from goal_runs g \
     join step_runs s on s.workspace_id = g.workspace_id and s.goal_run_id = g.id \
     join tasks t on t.workspace_id = s.workspace_id and t.step_run_id = s.id \
                 and t.step_attempt = s.attempt_count \
    where g.status in ('running', 'paused', 'verifying') \
      and s.status = 'succeeded' and t.status = 'completed' \
    group by g.workspace_id, g.id, g.status, g.updated_at \
    order by g.updated_at;"
```

这就是续租的范围（`packages/kernel/src/application/goal/files-keep.ts` `listGoalFilesToKeep`）。要放掉
某个目标占的目录，是由它的请求人或 owner 结束或取消这个目标，不要在主机上删目录：一个后面还要读这些文件
的步骤会因此暂停（`needs_decision`，说明「the files of step … are no longer there」）。

内核日志里的 `goal files keep complete` 每小时一行（多少目录、各状态多少）；`goal files keep: Task
directories not marked as their goal run's` 是 error：某个目录的 `owner.json` 与它的目标对不上，那是内核
缺陷或有人动了主机上的目录，要查。

### 17.2 升级与回退

- 内核和 worker-supervisor 必须同一次升级、同一次回退。新内核给每个目标步骤的 spawn 带 `goalRunId`，老
  supervisor 的 `TaskSpawnRequestSchema` 是 strict 的，会拒绝它们，所有目标步骤都起不来；反过来，老内核
  不调 `/task-dirs/keep`，新 supervisor 照常工作，但一步要读文件时没有续租。
- 两者之间没有启动依赖。升级时一次重建两者；若新内核先起、老 supervisor 还在，这段时间里目标步骤的 spawn
  会得到 400，那次尝试失败。回退时先停内核（`docker compose stop kernel`），换好两者的版本后再一起起。
- 回退前先查有没有计划用到 `filesFrom`（只读）：

  ```bash
  docker compose exec -T postgres psql -U nexttime -d nexttime -c \
    "select r.workspace_id, r.goal_run_id, r.revision, r.status, g.status as goal_status \
       from plan_revisions r \
       join goal_runs g on g.workspace_id = r.workspace_id and g.id = r.goal_run_id \
      where jsonb_path_exists(r.plan, '\$.steps[*].filesFrom');"
  ```

  老内核不认识 `filesFrom`，读不了这些计划。有行时：`goal_status` 还没结束（不是 `completed`、`failed`、
  `cancelled`，包括还没确认的 `proposed`）的目标先由请求人取消再回退；`status` 是 `proposed` 的待决修订
  先拒绝；已结束的目标回退后读不出详情，直到再升级回来。
