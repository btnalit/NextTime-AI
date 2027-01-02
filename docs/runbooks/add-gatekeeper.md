# Runbook：add-gatekeeper（新增一个接入包）

对应任务：development-tasks.md § S3.10（"`docs/runbooks/`：新增一个接入包（含清单导入与发布）"；
S3 实施波次表 W1-E 行）。设计依据：`docs/graph-ai-middle-platform-design.md` §5.1.4（Gatekeeper/
Operation/Connection）、§7.5（通用传输种类 + 接口清单）、§7.10（"接入包 `gatekeepers/<system>/`"）。

已有的完整工作示例：`docs/runbooks/host-gatekeepers.md`（`docker`/`ragflow` 两个预置接入包的主机
验收，含 CLI 路径与 S2.13 capability 路径的完整命令）——本文档不重复那份文档已经跑通的具体命令，
只讲"新增一个（本仓库还没有的）接入包"该怎么做，在需要具体命令时链接过去。

## 1. 目的

把一个新的外部系统（内部工具、SaaS API、MCP server、SSH 可达的主机……）接入平台，让 agent 能观察
它、并在审批之后对它执行受治理的写操作。完成后：一个已发布的 Gatekeeper 实例 + 已分类
（mode/blast_radius/auto_approvable/await_decision）并发布的 Operation 清单 + 授予目标用户的
Grant。

## 2. 先讲清楚三个容易混的概念（少走弯路）

**门（Gatekeeper）不等于"专属代码包"。** `@nexttime/gatekeeper-base` 的 `main()`
（`packages/gatekeeper-base/src/index.ts`）是一个完全由环境变量驱动的通用单传输门（README
"Building a concrete gate"）——`http`/`mcp`/`cli`/`ssh` 四种传输种类都能直接用它起一个 compose
服务，**不需要**写代码、不需要一个专属的 `gatekeepers/<system>/` 包。`accept-s2-ssh-gate`/
`accept-s2-http-gate`（`docker-compose.yml`）就是这么起的。只有当需要非文件形式的 manifest 来源、
多传输组合、或自定义凭证/映射逻辑时（`gatekeepers/docker`、`gatekeepers/ragflow` 均属此类），才需要
写一个专属包——见 §5。**先假设不需要**，往下走，撞到真正需要自定义逻辑时再回头看 §5。

**清单有两份拷贝，必须保持一致。** `GatekeeperBase`（`packages/gatekeeper-base/src/gatekeeper-
base.ts`）在**门自己的进程里**按 `Operation.name` 建一个 Map（`operationsByName`）——门服务实际处理
`/gate/observe`/`/gate/apply` 时，只认**它自己启动时通过 `GATE_MANIFEST_FILE` 加载的那份清单**，
请求体里只有 `{operation: "<name>", params}`，没有 `binding` 之类的额外信息。内核这边的
`create_connection{manifestSource}` 导入的是**图里的 Operation 草稿**（`find_operations`/审核向导
看到的那份），两者是**两份独立的拷贝**——只有 `manifestSource` 省略、走"直接问门要 `describe_
operations`"这条路径时，两份才**保证**是同一份（因为图里导入的就是门自己吐出来的那份）。见 §6 的
详细说明与 §9 的已知陷阱——这是本文档写作时在代码里核实到的一个真实、容易踩的坑。两份不一致时
门**拒绝调用**（遗留 K）：内核每次调用都带上它批准的那份定义的摘要（`operationDigest`），门与自己
运行的定义比对，不符即 409 `operation_definition_mismatch`、什么也不执行——以前是静默按门的那份执行。
比对的字段是 `name`、`binding`、`params_schema`、`result_mapping`、`mode`、`reversibility`（`ssh` 另含
`blast_radius`）；`description` 与 `auto_approvable` 等只影响内核侧治理的字段不计入。处理见 §12。
门在 `/gate/health` 的回答里带 `checksOperationDigest: true` 声明自己会这样比对（遗留 215，`GatekeeperBase`
自动带上，经 `registerGateRoutes` / `createGatekeeperServer` 调用时成立）。不带这个声明的门有两种，平台分辨不了：
基于 v0.46.0 起、遗留 215 之前的 `gatekeeper-base` 的门会比对，只是不声明；基于更早的 `gatekeeper-base`、或不基于
它的门不比对也不拒绝，照门自己的那份执行。平台照常调用这两种门，只在「系统与授权」的门详情里标「未声明校验摘要」
（门答不了健康检查时不显示这一行）。要去掉这个标记，用当前版本的 `gatekeeper-base` 重建门。

**一条落地路径，两个入口（P0b）。** 不论从哪个入口进来，Gatekeeper 都由同一个落地函数写入并记下来源：
①**平台目录**：打包门（ssh / cli，页面**不假装能建**，只显示部署清单并等门 announce）与门宿主实例
（http / mcp，管理员在平台"集成"页建实例、凭证直达门宿主，P-B2a，不需要 compose 服务）进平台目录，管理员
启用实例后工作区一键启用（`enable_gate_instance`，同时发布 Operation），见 §4b 与
`docs/runbooks/host-gatekeepers.md` §5；②**工作区自接**：不在目录里的门由工作区自己接入（`request_connection`
卡片 → owner `create_connection` → `publish_manifest` → `connect_gatekeeper` 授权，见
`docs/runbooks/host-gatekeepers.md` §10），平台管理员可以在"集成 → 自己接入的门"里逐个暂停 / 恢复。两个入口
共用平台"集成"页与工作区"系统与授权"页右上角同一个"接入一个系统 Connect a system"启动器（S6-C）。原来的
主机操作员 CLI `bootstrap.js register-gatekeeper` 已移除（它绕过目录规则，`--publish` 整份发布不留审计）。
本文档 §4–§7 默认走②（它同时覆盖了"给谁用"这一步），§4b 讲①。

## 3. 前置条件

- 目标主机已完成 `docs/runbooks/host-gatekeepers.md` §0 的全部前置（数据目录、`.env`、
  `secrets/gate.token` 已生成——`docs/runbooks/key-rotation.md` §3 有该密钥的完整说明）。
- 有一个 workspace 与至少一个 owner Principal（`docs/runbooks/host-gatekeepers.md` §4，或复用已有
  的）。
- 目标系统的地址与凭证：`http`/`mcp` 需要一个可达的 base URL；`ssh` 需要主机、用户、私钥；`cli`
  需要门进程能执行的命令模板。
- 若目标系统凭证是"每用户各自持有"（而不是整个门共享一份服务账号），确认这一点——决定 §6 里
  `credentialKind: 'connected_account'` 还是 `'shared'`。

## 4. 步骤 A：起一个通用门实例（最快路径，无需写代码）

以 `http` 为例（`mcp`/`cli`/`ssh` 的 env 变量对照见 `packages/gatekeeper-base/README.md`"Building
a concrete gate"与"Manifest format"两节；`accept-s2-ssh-gate`/`accept-s2-http-gate` 在
`docker-compose.yml` 里是两个可直接抄的完整样板）：

1. 写清单 `<NEXTTIME_DATA>/config/gatekeepers/<system>/manifest.json`（数组，元素形状见 §6）。
2. 在本机的叠加文件里加一个服务（放在哪、为什么不改 `docker-compose.yml`，见 §4.1）：

```yaml
services:
  gatekeeper-<system>:
    image: nexttime-ai-gate-host      # 每个发版都带的 gatekeeper-base 镜像，不在主机上构建
    pull_policy: never
    # 自连门（R-01，见下方说明）：不挂平台 gate_token，读自己的连接密钥
    environment:
      GATE_KERNEL_TOKEN_FILE: /data/gate/kernel.token
      GATE_TRANSPORT_KIND: http                       # 或 mcp / cli / ssh
      GATE_TARGET_BASE_URL: http://<system>:8080      # http 用这个；mcp 换成 GATE_TARGET_ENDPOINT
      GATE_CREDENTIAL_MODE: shared                    # 或 connected_account（见 §3 判断）
      GATE_MANIFEST_FILE: /data/config/manifest.json
      GATE_PORT: "8090"
    volumes:
      - "${NEXTTIME_DATA}/gatekeepers/<system>:/data/gate"
      - "${NEXTTIME_DATA}/config/gatekeepers/<system>:/data/config:ro"
    networks: [control]
    restart: unless-stopped
```

3. 主机侧建数据目录（`GATE_DATA_DIR` 承载幂等 apply 存储/`ConnectedAccountStore`），并放进这个门
   自己的连接密钥——owner 调 `mint_connection_secret`（控制台"直接注册门"表单打开时显示的那一把同样可用），
   §7 第 3 步 `create_connection` 带同一把（一把只接一个门，签出后 24 小时内用，遗留 711）：
   ```bash
   mkdir -p "${NEXTTIME_DATA}/gatekeepers/<system>"
   printf '%s\n' '<ntgc1_...>' > "${NEXTTIME_DATA}/gatekeepers/<system>/kernel.token"
   chmod 0640 "${NEXTTIME_DATA}/gatekeepers/<system>/kernel.token"
   chgrp 10001 "${NEXTTIME_DATA}/gatekeepers/<system>/kernel.token"
   ```
   **这样起的门是自连门**（R-01，维护者决定 D-01）：它不 announce（没有 `GATE_ID`），不在平台目录里，
   内核给它的只会是它自己的连接密钥，**绝不是**平台 `gate_token`。它跑在平台 `control` 网络上、用裸服务名，
   内核的出站目标判定（R-27）默认拒绝这种地址：把 `gatekeeper-<system>` 加进 `.env` 的
   `NEXTTIME_CONNECTION_ALLOW_HOSTS`（逗号分隔）后 `docker compose up -d --no-deps --force-recreate kernel`。
   想让 compose 里的门用平台 `gate_token`、走平台目录，就按 §4b 的打包门路径（`GATE_ID` + announce）起。
4. 起服务并验证协议端点（用的是这个门自己的连接密钥）：
   ```bash
   docker compose up -d gatekeeper-<system>
   GATE_TOKEN=$(cat "${NEXTTIME_DATA}/gatekeepers/<system>/kernel.token")
   docker compose exec -T kernel node -e "
   fetch('http://gatekeeper-<system>:8090/gate/health', {headers:{authorization:'Bearer ${GATE_TOKEN}'}}).then(r=>r.text()).then(console.log)
   "
   docker compose exec -T kernel node -e "
   fetch('http://gatekeeper-<system>:8090/gate/describe_operations', {headers:{authorization:'Bearer ${GATE_TOKEN}'}}).then(r=>r.text()).then(console.log)
   "
   ```
   期望：`health` 返回 `{"ok":true,"result":{"status":"ok"}}`；`describe_operations` 返回 §6 写的
   清单原样。

若目标系统走 `https` 且证书自签，见 `docs/runbooks/host-gatekeepers.md` §11.1（`GATE_TLS_CA_FILE`/
`GATE_TLS_SERVERNAME`——**不要**用 `NODE_TLS_REJECT_UNAUTHORIZED=0`，`fix/gate-protocol-hardening`
之后门会直接拒绝启动）。

### 4.1 本机自己的服务写在哪：`docker-compose.override.yml`

主机上加的门、改的 compose 设置都写进叠加文件，**不改入库的 `docker-compose.yml`**：升级要检出新版本，
改过的入库文件会让检出失败，或者被覆盖掉。

| 什么 | 放在哪 |
|---|---|
| 叠加文件本身 | `<NEXTTIME_DATA>/config/docker-compose.override.yml`，每晚的文件备份带着它（`backup-restore.md`） |
| 检出目录里的 `docker-compose.override.yml` | 指向上面那个文件的链接，git 忽略它。compose 在检出目录里自动把它和 `docker-compose.yml` 合在一起，所有命令（包括 `apply-release.sh`）不用加参数 |
| 清单、ssh 命令策略 | `<NEXTTIME_DATA>/config/gatekeepers/<system>/`，只读挂给门 |
| 门自己的数据 | `<NEXTTIME_DATA>/gatekeepers/<system>/`，属主 `10001:10001` |
| 私钥、`known_hosts`、令牌 | `<NEXTTIME_DATA>/secrets/gatekeepers/<system>/`（平台自己的密钥目录也在 `secrets/` 下，门的单放一层，不会重名），`root:10001`，目录 0750、文件 0640，只读挂给门；不进文件备份 |

- 建链接（§4b 的准备命令里已有）：`ln -s <NEXTTIME_DATA>/config/docker-compose.override.yml docker-compose.override.yml`。
  检出目录里原来就有一个真文件时，先把它移到 `config/` 下再建链接。
- **令牌、密码不要写进叠加文件**（`environment:` 也不行）：`config/` 只读挂给内核，也进每晚的文件备份。门的凭证只放
  `secrets/gatekeepers/<system>/`，叠加文件里写它在容器里的路径。
- ssh 门的准备命令可以重跑：已有的私钥和 `known_hosts` 都保留。目标真的换了主机密钥时，先删掉 `known_hosts` 再跑，
  把打印出来的指纹重新核对一遍；门每次连接都读这个文件，换掉立刻生效，不用重启。
- 链接丢了，或它指的文件不在，compose 当作没有叠加文件，不报错，本机的门会在下一次 `up` 时不在栈里。换一份检出、
  或在新主机上恢复备份之后，重建链接再用下面的命令核对。
- `.env` 里设了 `COMPOSE_FILE` 时 compose 不再自动读叠加文件，要在那一行末尾加上 `:docker-compose.override.yml`。
- 几个门写在同一个文件的 `services:` 下，一个门一段。不要写平台自己的服务名（`gatekeeper-docker` 等）：那是改平台的
  服务，不是加一个门。
- 镜像用 `nexttime-ai-gate-host` 并写 `pull_policy: never`：它就是 `packages/gatekeeper-base` 的通用镜像，随每个发版
  发布并验签，升级时 `apply-release.sh` 的 `up` 会把本机的门一起换到新版本。
- 改完核对：`docker compose config -q && docker compose config --services | grep gatekeeper`。
- 以前按旧写法把服务块加进 `docker-compose.yml` 的主机，升级之前把那一段搬过来（`build:` 换成上面两行镜像设置，清单从
  `deploy/gatekeepers/` 搬到 `config/gatekeepers/<system>/`），`git diff docker-compose.yml` 确认没有别的改动后再把它
  恢复原样。`GATE_ID` 不变就还是同一个门实例，不用重新接入。

## 4b. 步骤 A'：从控制台接入——"接入一个系统"启动器（S6-C）

对应 `docs/console-completion-plan.md` §5.6 / §5.9 "Launcher"。平台"集成"（`#/platform/integrations`）
与工作区"系统接入"（`#/govern/systems`）两页右上角的主按钮都是同一个四步启动器：
**选类型 → 连接与凭证 → 能力与策略 → 握手验证**（`packages/web/src/components/connect/
ConnectSystemLauncher.tsx`）。按第一步选的种类分两条路：

### http / mcp：门宿主实例（不需要 compose 服务）

| 步 | 谁 | 页面做什么 | 内核能力 |
|---|---|---|---|
| 连接与凭证 | 管理员 | 在启动器里直接填 `CreateGateInstanceForm`（gate id、目标地址、凭证模式、http 的 OpenAPI 清单 URL、接入包）；接入包默认是**这个系统自己的**（按 gate id 生成，可改；同一系统的几个实例填同一个名字，表单列出已有的同类接入包），名字新的由内核在同一事务里建成 `platform_preset`；也可以选通用接入包（`http` / `mcp`），那样和工作区自连的同类系统共用（P1）。通用名配错种类、或填了打包门的接入包，409 `connector_kind_mismatch` / `connector_packaged`，什么都不写；`shared` 模式随后"获取 5 分钟令牌"把共享凭证**直接 POST 到门宿主**（经 caddy `/gate-host/*`，内核不经手）；然后等门宿主接管（默认 60 秒内，页面每 5 秒重查） | `create_gate_instance`、`issue_gate_host_token` |
| 能力与策略（平台侧） | 管理员 | **启用**该实例——按钮只在 `discovered` 出现（B7；`disabled` 显示"重新启用"，`enabled` 无按钮）；系统自己的接入包新建即平台预置，这里只剩启用；若接入包不是**平台预置**（选了通用接入包，或管理员改过模式），页面提示并可一键设为 `platform_preset`（否则工作区在目录里看不到它，`connector_not_preset`）；注意**通用**接入包（`http` / `mcp`）设为平台预置后，工作区就不能再自己连这一种类的系统（`create_connection` / `request_connection` 只认通用接入包"可自连"，409 `connector_not_self_serve`，R-40；例外是试验工作区里平台管理员自接 `http` / `mcp` 不受此限，每次审计 `connection.trial_self_connect`；接入包设为禁用后没有这个例外），系统自己的接入包没有这个副作用 | `update_gate_instance{status}`、`set_connector_mode` |
| 能力与策略（工作区侧） | owner | **在本工作区启用**（注册 Gatekeeper、导入并**发布** announce 的 Operation、写工作区链接）→ 审核分类（同接入向导第④步，`propose_operation` / `publish_operation`）→ 授予成员（成员下拉来自 `list_principals`） | `enable_gate_instance`、`connect_gatekeeper` |
| 握手验证 | 管理员 / owner | "测试连接"（平台侧）+ 状态 / 健康 / 本工作区的门链接 | `test_gate_instance` |

**门升级后清单变了（R-18，决定 D-18）**：实例一旦被管理员启用或禁用，门（打包门或门宿主实例）再
announce 的清单只要改了 Operation 集合或任何一项需要审阅的字段（除 `description` 外都算），就**不生效**，
挂在实例上等管理员确认——集成页该实例详情抽屉里出现"审阅并采用"，列出新增 / 移除 / 变更（旧 → 新）的
Operation，确认时按摘要采用恰好那一版（`confirm_gate_manifest`；期间门又 announce 了别的版本则拒绝
`manifest_changed`，重新审阅）。清单不变的重启不产生任何待确认项。采用后，新启用的工作区导入新清单；
已启用的工作区不会自动变，owner 在"系统接入"里用"与门公告对齐"（同样先预览再确认）对齐。管理员在门宿主
接管前就启用的实例，第一次 announce 的清单同样要先确认。

从**工作区页**打开时，非管理员在平台侧步骤看到"需要管理员在平台集成页创建实例"与链接，并可从
平台目录（`list_available_gate_instances`——只含已启用且接入包为平台预置的实例）选一个已有实例
继续；平台管理员则可在原地完成两侧。从**平台页**打开时，工作区侧步骤链接到"系统接入"页。

### ssh / cli：打包门（页面只给清单，等 announce）

页面给出一份照抄就能用的清单：准备命令（目录、密钥、目标机器的主机指纹、§4.1 的链接）、操作清单、ssh 的命令策略、
叠加文件里的服务块、启动命令。填了 `GATE_ID` 后，路径和名字都已经替换好，只剩 `<target-host>`、`<user>` 和
`<NEXTTIME_DATA>` 要自己填。原文只有一份，在 `packages/shared/src/packaged-gate.ts`（`packagedGateDeployment`），
页面和 staging 的接入演练（§10.2）都从那里取，本文不再抄一遍。在主机上不开控制台也能打印它：

```bash
docker compose run --rm --no-deps -T kernel node --input-type=module -e "
import { packagedGateDeployment } from '@nexttime/shared';
const d = packagedGateDeployment({ kind: 'ssh', gateId: 'gatekeeper-<system>' });
console.log([d.prepare, ...d.files.map((f) => '# ' + f.path + '\n' + f.content), d.start].join('\n'));
" </dev/null
```

服务块里和 §4 的自连门不同的地方，是 P-B1 **自注册三件套**（`packages/gatekeeper-base/src/announce.ts`）：
`GATE_ID`（稳定身份，`^[a-z0-9][a-z0-9-]{1,63}$`）、`GATE_CONNECTOR` 与 `GATE_SERVICE_NAME`、以及打包门共用的 announce
凭证 `internal_gate_to_kernel`（R-03，挂在门读取的路径；内核只在 announce 和读本门的两份名单（可改动的项目、可读日志的平台服务）上放行它，绝不挂根
`internal_token`）。

**ssh 的命令策略不能省。** `GATE_SSH_POLICY_FILE` 指向一个 JSON 数组，每条 `{pattern, mode, blastRadius,
autoApprovable}`。门在执行前拿实际命令去匹配：清单里声明为 `observe` 的操作，命令要匹配到一条 `observe` 规则才会执行；
没有策略文件时一条都匹配不到，每次读取都被拒绝（`command classifies as unclassified`）。这样的门照样登记，但健康显示为
「配置不全」（`misconfigured`），页面列出它拒绝的操作，门的日志启动时也有一行 warn（遗留 1185；此前显示健康）。
只报光看策略就能确定的：带参数的命令，只有在没有任何规则可能放行它时才算。`pattern` 是对整条命令的正则，写成 `^…$`，
不要写宽。写错了门不启动：`mode`、`blastRadius` 不是认识的词，`pattern` 是空的或不是合法正则，`autoApprovable` 不是
`true` / `false`（写成 `"true"` 也算），日志写明第几条规则的哪个字段；整个文件不是合法 JSON 或读不到，日志写明是
`GATE_SSH_POLICY_FILE`。

两条内核规则，光看 compose 文件猜不到（启动器在填 `GATE_ID` 时就拦下第一条）：
- `GATE_CONNECTOR` **必须是系统专属名**（`ops-host`、`backup-cli`……），且只给同一种类的打包门用。
  内核在每次会写入接入包的 announce 上检查（P1）：通用名（`http` / `mcp` / `cli` / `ssh`）或管理员为门宿主
  实例起的接入包名，拒 409 `connector_not_packaged`；同名接入包已是别的种类，拒 409
  `connector_kind_mismatch`。被拒时什么都不写，门日志每轮一行 warn（带这个 code），实例不出现或停止心跳。
- 启动后它 announce 到内核，出现在"集成 → 门实例"为**未启用 discovered**；管理员**启用**它并把该
  接入包设为**平台预置**后，工作区 owner 才能在"系统接入"里启用（`list_available_gate_instances`
  的 `where` 就是这两个条件）。

启动器在"连接与凭证"步等门出现：管理员视角每 5 秒重查 `list_gate_instances`（所有状态），非管理员
视角重查 `list_available_gate_instances`（只有管理员启用 + 预置之后才会出现，页面有说明）；填了
`GATE_ID` 的话出现即自动选中，后续步骤与 http / mcp 相同（平台侧启用 → 预置 → 工作区侧启用 →
审核 → 授予 → 握手）。

### 与本文其它路径的关系

- 走门宿主（http / mcp）的实例**不能**再用 §7 的 `create_connection` 接一遍——内核对指向平台目录
  实例的 `endpoint` 拒绝 `endpoint_is_platform_gate`（STATUS 遗留 36），唯一入口是
  `enable_gate_instance`（启动器的"在本工作区启用"）。
- §7 / §8 的 capability 路径与接入向导仍然可用（页面上的"直接注册门"与"接入向导"两个次级按钮），
  适合自连的、不进平台目录的门（接入包 `self_serve` 模式）。
- 页面上一个 `requested` 的连接申请现在可以**取消**（`cancel_connection_request`，C26）：本人取消
  自己的，owner 可取消任何；非 `requested` 状态 409。

## 5. 步骤 B：需要自定义逻辑时——写一个专属 `gatekeepers/<system>/` 包

以 `gatekeepers/docker`（`packages/gatekeeper-base`README"Building a concrete gate"提到的、绕开
env 驱动 `main()`、直接组合 `GatekeeperBase`/`createGatekeeperServer` 的路径）为模板：

```
gatekeepers/<system>/
├── Dockerfile
├── package.json          # workspace 成员，见 pnpm-workspace.yaml 的 "gatekeepers/*"
├── manifest.json          # 或代码内联生成（gatekeepers/ragflow 的方式）
├── src/
│   ├── index.ts           # 组合 GatekeeperBase + createGatekeeperServer + 自定义 transport/凭证
│   ├── transport.ts        # 若目标系统的调用逻辑比 http/mcp/cli/ssh 四种通用传输更复杂
│   └── *.test.ts
├── tsconfig.json
└── vitest.config.ts
```

在 `docker-compose.yml` 里新增对应服务块（additive-only）。何时需要走这条路而不是 §4：
`gatekeepers/docker` 需要 dockerode 而非通用 http/cli 传输；`gatekeepers/ragflow` 需要自定义
TLS/错误信封处理（README"RAGFlow 的 `{code, data}` 错误信封对协议不可见"）。若目标系统能用一个
`GET`/`POST` + 固定 base URL、或一个 MCP `tools/list`、或 SSH 命令模板描述，走 §4 更快。

## 6. 清单编写（Operation 分类）

一个 `Operation`（`@nexttime/shared` 的 `OperationSchema`，`gatekeepers/docker/manifest.json`是最
简短的真实例子）：

```json
{
  "name": "widgets.list",
  "binding": { "kind": "http", "method": "GET", "path": "/widgets" },
  "params_schema": { "type": "object", "properties": {}, "additionalProperties": false },
  "mode": "observe",
  "blast_radius": "low",
  "reversibility": false,
  "auto_approvable": true,
  "await_decision": false,
  "reads": ["Widget"],
  "writes": []
}
```

| 字段 | 怎么定 |
|---|---|
| `mode` | `observe`（只读，不产生 ActionRequest）或 `execute`（治理写操作） |
| `blast_radius` | `low`（默认自动批准，design §11）/ `medium` / `high`——影响半径，不是"敏感度" |
| `auto_approvable` | `false` 一旦设定，任何工作区策略都不能把它转成自动批准（`governance/policy/engine.ts` 的 `operation_not_auto_approvable` 分支无条件先于策略检查——见 `docs/runbooks/host-accept-s2.md`"已知偏离"关于 `ssh.run_command` 的说明，这是一处容易踩的反直觉行为：想要"默认要审、但 owner 可以设成总是允许"，`auto_approvable` 必须是 `true`，靠 `blast_radius` 不是 `low`（默认仍会 `require_approval`）来保证初始状态需要审批，而不是靠 `auto_approvable:false`） |
| `await_decision` | `true`：调用方等到有决定（或超时）才返回；`false`：立即返回 `pending_approval` + `simulate`，调用方下一轮再看结果。执行类操作默认建议 `true`（更保守，`docs/runbooks/host-gatekeepers.md`"已知偏离"里 `compose.up`/`compose.down` 的选择） |
| `reversibility` | 是否实现了 `/gate/revert`（门自己的 transport 是否提供 `revert`） |
| `reads`/`writes` | 该 Operation 观察/影响哪些图 ObjectType——若这些类型还不存在，先走 `docs/runbooks/add-domain-pack.md` |
| `target`（可选，只对 `execute`） | 一次调用作用于哪一个实例：`{"object_type": "Container", "params": ["id"]}`。声明了，同门的请求只和同一实例、整门的请求排队；不声明就和这个门上的所有请求排队。规则见 §6.1 |
| `binding` | 与门自己的 `GATE_TRANSPORT_KIND` 匹配：`http` → `{method,path}`；`mcp` → `{tool_name}`；`cli` → `{command_template}`；`ssh` → `{command_template}` 或 `{command_pattern}`（`command_pattern` 必须匹配**整条**命令，门按 `^(?:…)$` 处理；写成前缀的 `^show\b` 只放行恰好是 `show` 的命令，要放行参数就把整行写出来，参数只放远端 shell 当普通文本的字符，如 `show( [A-Za-z0-9_./:@%+=,-]+)*`。`.*`、`\S+` 或任何容得下 `;`、`&`、`\|`、`$`、反引号、引号的字符类都会让第二条命令搭车（`show x; reboot`）；策略表按分隔符把整行切段、每段都分类，取最严（遗留 148），只在搭车那段的分类超出 Operation 的声明时拦下——observe 的 Operation 会拒，声明 `high` 的 execute Operation 照样跑。`command_template` 的占位符不要自己加引号：门把每个参数值当一个词填进去（POSIX 单引号），模板里给占位符自己加引号或反斜杠的词（`"{a}"`、`\{a}`）会被拒；值里有命令分隔符、引号、反斜杠、别的控制字符或空白时不分 mode 一律拒绝，报错只说参数名不说值，所以填进去的值在任何远端都只是一个词，起不了别的命令、开合不了引号；但一个词仍能改变命令的意思（RouterOS 上位置参数填 `count=100000` 就成了命名参数，`a,b,c` 成了列表），位置参数请在 `params_schema` 里用 `pattern` 或 `enum` 收窄；模板里不以 `-` 开头的词填完以后也不能以 `-` 开头（遗留 1006，同 `cli`），要传选项就把选项名写进模板（`--count={n}`）。值需要空格或这些字符的 Operation 改用 `command_pattern` 绑定，在模式里写明允许什么；避免 `(\w+\s?)+` 这类嵌套量词，锚定后差一点匹配上的命令会让匹配指数级回溯）。`http` 的 `path` 拼在 base URL 自己的路径之后（base URL 带前缀也保留）；`{param}` 路径参数只能是**一个路径段**——空值、`.`、`..`、含 `/` 或反斜杠（任何一层百分号编码后也算）一律在发请求前拒绝（R-22），所以模板不能被参数带到未发布的上级端点 |
| `binding.absent_statuses` / `binding.absent_exit_codes`（可选，只对 `observe`） | 目标的哪些回答表示「要查的东西不存在」：`http` 只能写 `404`、`410`；`cli` / `ssh` 写退出码 1–125（最多 8 个；0、126、127、信号、ssh 自己的 255 都不行）；`mcp` 不能写。目标回答其中之一时，这次观察记为「不存在」（`absent`），不算调用失败；目标的响应体从不参与判断，没声明的回答照旧算失败。声明是 `binding` 的一部分，改了会改摘要，要重新审核发布；只换顺序不算改，摘要按从小到大算。请按从小到大写：基于旧版 gatekeeper-base 的门按写的顺序算摘要，顺序乱了就和平台的摘要对不上，这个 Operation 的调用会被门拒绝。`execute` 的 Operation 不能写（清单会被拒绝）。控制台目录里的 Operation 详情会写出这些回答。**只能声明「在门用的凭据下，只有东西不存在时才会给」的回答**，见表后的说明 |

**声明「不存在」的回答之前**：目标对「没权限看」「地址不对」「别的错误」也给同一个回答时，不能声明。否则这些情况会被记成「不存在」，依赖它的检查（比如「已经删掉了」的目标验收）就成了假证明。常见的不合格例子：

- `ls`、`stat`、`test -e`：「没有这个文件」和「没有权限」退出码相同（1 或 2）；`kubectl get` 碰到任何错误都退出 1；`sudo -n` 要密码时退出 1。
- 对调用方看不到的资源回 404、借此隐藏它是否存在的 API；base URL 或 path 配错时的 404；目标前面的反向代理不认这个 host 时回的 404。

`cli` / `ssh` 请用能区分这两种情况的命令，或者写一个包装脚本，确认不存在时才用一个专门的退出码（比如 3）退出。`command_pattern` 绑定上的声明，必须对这个模式允许的每一条命令都成立。`http` 只在门的凭据看得到这个资源（只要它存在）的路径上声明 404 / 410。

**发布时由人确认**（S11「门确认不存在」B-a）：带这种声明的 Operation，只有人在发布时确认「门用的凭据看得到要查的东西，目标只在它不存在时才这样回答」才能发布：

- `publish_operation` 要带 `absentAnswersReviewed: true`，否则 400 `absent_answers_review_required`（`details.absentAnswers` 写着要确认的回答）。控制台目录里，这种草稿的「发布」按钮上方有一个勾选框，勾上才能点。`publish_operation` 只开放给人的通道（任何 agent Handle 的范围里都没有它），记下的确认人就是调用它的人。
- 发布出的版本记下确认人和时间，目录的 Operation 详情里显示确认人和「确认于 N 前」；需要确认之前发布的版本显示没有人确认过。
- 整批发布（`publish_manifest`、`enable_gate_instance`）不发布这种草稿，把它们留作草稿，结果里的 `absentAnswerDrafts` 列出名字和回答，控制台给出逐个去目录发布的链接。
- 清单、`propose_operation` 写进定义里的确认字段一律丢掉：确认只能由发布时的人给出。所以提议出的修订草稿（比如接入向导里的重分类）发布时要重新确认。变更计划（ChangePlan）里的 Operation 修订不改定义，沿用当前版本的确认；当前版本没有确认时，修订出的版本也没有。
- 平台靠「不存在」下结论时（目标或步骤的 absence 验收通过，或核对一次结果不明的动作后记下 `effect_seen`），Observation 记下当时所问版本的确认人和时间。数据库只在这个 Operation（同一个门、同一个名字）有某个已发布、或之后被弃用的版本记着同样的确认人和时间时才接受（goal 0020、governance 0046，遗留 496）。

### 6.1 目标声明（`target`，可选，只对 `execute`；S11 GO12）

同一个门的执行请求默认排成一条队：每个请求都要等这个门上所有更早的请求结束，一个等审批的请求会挡住这个门上的其他所有动作。`execute` 的 Operation 可以声明一次调用作用于哪一个实例，平台就只让作用于同一实例的请求互相等待：

```json
"target": { "object_type": "Container", "params": ["id"] }
```

- **冲突规则**：同门两个请求，只要任一个作用于整个门（没有声明），或者两个作用于同一实例（同一 `object_type`，`params` 的值按声明顺序逐个相等），后到的就要等先到的结束。别的实例上的请求照常执行，等审批的请求只挡同一实例和作用于整个门的请求。
- **保证的是互斥，不是严格顺序**：冲突的两个请求不会同时执行，这一条由数据库在请求开始执行的那一刻检查（governance `0031`），不靠排水器读到的队列。但它不保证严格按发起时间执行：「先到」按发起请求的事务开始时间算，事务提交得晚的请求，会排在已经开始执行的、后发起的冲突请求之后。目前没有门依赖这个顺序。如果你的门要求严格按发起顺序执行（比如后一次调用依赖前一次的结果），排队给不了这个保证，先提出来单独设计，不要依赖现在的行为。
- **请求记下目标**：发起请求时按当时**已发布**的版本和这次调用的参数记下实例，之后发布的修订不会挪动已在队里的请求。草稿调用、参数缺失或类型不对的调用作用于整个门。
- **治理字段**：`target` 和 `reads` / `writes` 一样是治理字段，不进定义摘要。新增或换一个声明算放宽，要人确认；去掉算收紧。控制台目录的 Operation 详情会写出「排队范围」。

**机器检查的规则**：不合法的声明在导入清单、门公告、`propose_operation`、门自己读清单文件时都会被拒绝，并给出原因码。前三个入口回 400 `invalid_operation_target`，`details.reason` 是原因码：

| 原因码 | 规则 |
|---|---|
| `target_not_execute` | 只有 `execute` 的 Operation 能声明 |
| `target_type_not_sole_written` | `writes` 必须包含 `object_type`，`reads` / `writes` 里不能有别的类型（碰到别的类型的调用可能和那个类型上的调用冲突，而声明说不出来） |
| `target_params_duplicate` | 同一个参数写了两次 |
| `target_param_not_required_scalar` | 参数必须在 `params_schema.required` 里，类型是 `string` 或 `integer`（数组或对象指的不是一个实例） |
| `target_param_secret` | 参数名像秘密字段（`password`、`token`、`apiKey` 之类，规则同 `namesASecretField`）：请求会原样保存目标的值，并在审批详情和等待说明里显示，那里不做脱敏 |
| `target_arity_inconsistent` | 同一个门里，指同一个 `object_type` 的声明参数个数不同 |

**机器查不了、由声明者负责的部分**：

1. **身份参数要是规范身份。**同一个实例只能有一种写法。平台在发起请求时按调用给的参数值逐字比较，门在执行时才把别名解析成实例，帮不上排队。比如 docker 的 `id` 既收容器名也收容器 id，`restart("web")` 和 `restart("3f2a…")` 可能是同一个容器，平台看来是两个实例，两条请求可能同时执行（见 `gatekeepers/docker/README.md`）。所以：
   - 能让 `params_schema` 只收规范写法（比如完整 id 的 `pattern`）就这样做；
   - 做不到的，在门的 README 写明这个限制，请调用方每次用同一种写法；
   - 删除、覆盖这类两次并发执行后果严重的 Operation，身份规范不了就不要声明 `target`。
2. **一个调用作用于多个实例就不声明。**比如 `compose.down` 停一个项目下的所有容器，或者批量操作。不声明就是作用于整个门，和所有请求冲突，所以永远安全。
3. **同一个门里，指同一类型时身份参数的顺序一致。**比如两个 Operation 都用 `["zone", "id"]`，不要一个写 `["id", "zone"]`。

`importOpenApi(document)`/`importMcpTools(toolsListResponse)`（`@nexttime/gatekeeper-base`）能从一
份 OpenAPI 3.x 文档或 MCP `tools/list` 响应**自动**推导出草稿清单（`GET`/`readOnlyHint` →
`observe`，其余 → `execute`，且新导入的 `execute` 一律 `auto_approvable:false, await_decision:
true`，等 owner 逐条审核后再发布，I17）——不需要手写每一行，见 §7 的导入路径。
`importOpenApi` 会读 path 级的 `parameters`（Operation 自己声明的同名同位置参数覆盖它），并把
指向同一文档的 `$ref`（`#/components/…`）原地展开；自我引用的 schema 在重复处写成 `{}`。跟不了的
`$ref`（指向别的文档、指针不存在）不猜：这个 Operation 的 `params_schema` 只收读得到的参数，不再是
接受一切的 `{}`。展开引用复制出来的内容有上限：每个 Operation 10000 个单位，整份文档 100000 个
单位（跟一次引用算一个单位，从引用里复制出的每个 schema 值也算一个，文字每 64 个字符再算一个；
Operation 自己原地写的不算），嵌套最多 512 层。整份文档的预算按 path 的顺序花，文档前部有个很大的
Operation，后面的 Operation 就可能落到上限，定义随之变化（已发布的会回到 409，等对齐）。超过的 Operation 的 `params_schema` 是 `{"$ref":"#/x-nexttime-inline-limit"}`，ajv 编译
不了，调用一律 400 `invalid_operation_schema`：换一份小一些的文档导入，或者手写门的清单。`$ref`
旁边的兄弟关键字如果会盖掉目标自己的约束（目标 `maxLength: 3`，旁边写 `maxLength: 100`），或者会
改变目标某个关键字的含义（目标 `additionalProperties: false`，旁边写 `properties`；目标自己有
`unevaluatedProperties`；`http.ts` 没有列出的关键字），两者放进 `allOf` 同时生效，不会放宽。只是自己加
一条约束的（`pattern`、`required` 等）照常写进目标，`unevaluatedProperties` 也写进目标（这是 OpenAPI
3.1 关上被引用 schema 的写法）。`description`、`example`、`discriminator`、`x-` 扩展这类注解照常覆盖。
注意：`additionalProperties: false` 看不到目标里的 `properties`，所以目标有 `properties`、旁边写
`additionalProperties: false` 时，放进 `allOf` 后这一处只收 `{}`；写在请求体顶层则读不出请求体。处置是
把它写进被引用的 schema，或者手写这个 Operation 的 `params_schema`。OpenAPI 3.0 的 `nullable: true`
写在 `$ref` 旁边时，目标有 `type` 就让这一处可以为 null，没有 `type` 就忽略（ajv 不接受没有 `type` 的
`nullable`）。门按 schema 自己的 JSON Schema 版本校验参数（遗留 803）：`$schema` 写的是 2020-12、
2019-09 或 draft-07（`http`/`https` 都认），就按那一版校验。没写 `$schema` 时看用了哪些关键字：用了只有
2020-12 才有的 `prefixItems`、`$dynamicRef`/`$dynamicAnchor`，按 2020-12；否则用了 `unevaluated*`、
`dependentRequired`、`dependentSchemas`、`minContains`/`maxContains`、`$recursiveRef`/`$recursiveAnchor`，
按 2019-09（这些关键字在两版里含义相同，2019-09 还保留了数组形式的 `items`）；都没用就照旧按 draft-07。
只在 `discriminator`、`externalDocs` 这类注解里出现的同名键不算。按 draft-07 校验时 `unevaluatedProperties`
不生效，写了 `properties` 的 schema 照旧默认不收多余参数。`discriminator` 会留在 schema 里，但门不校验它。
请求体顶层是组合
（`allOf`、`anyOf`、`oneOf`、`not`，包括上面兄弟关键字产生的 `allOf`）或者只是引用自己时读不出来：
这个 Operation 只收参数。不是 JSON 对象的请求体也一样读不出来：调用时把剩下的参数作为一个 JSON 对象、
用 `content-type: application/json` 发出去，所以其他媒体类型（`multipart/…`、`application/merge-patch+json`
这类 `+json`）、数组、字符串请求体都不进 `params_schema`，这个 Operation 只收参数
（`application/json; charset=…` 仍算 JSON）。要带这类请求体调用，就手写门的清单。没有列出任何属性的
对象请求体、没有 schema 的 `application/json` 请求体仍然接受任意参数，和以前一样。

## 7. 注册、导入清单、发布——capability 路径

同 `docs/runbooks/host-gatekeepers.md` §10 完整走一遍（`WORKSPACE_ID`/`OWNER_ID`/`OWNER_KEY`
的取得方式见该文档 §4），本文档只给出针对**新**门实例的调用骨架：

```bash
# 1. request_connection —— 任何 member 都能发起
curl -s https://<host>:8443/api/cap/request_connection \
  -H "Authorization: Bearer ${MEMBER_OR_OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"kind":"http","target":"<system>"}'
# {"ok":true,"result":{"id":"<cr-uuid>","status":"requested",...}}   —— 主键统一叫 id
#   （docs/wire-contract-conventions.md §1"单资源结果主键一律 id"），第 3 步 create_connection
#   参数里的 connectionRequestId 字段名不变，只是这里取的是 result.id 这个值。

# 2. owner 在 web 控制台"治理 → 系统接入"（#/govern/systems）能看到这张卡片；或 CLI/curl：
curl -s https://<host>:8443/api/cap/list_connection_requests \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' -d '{"status":"requested"}'

# 3. create_connection —— owner 完成这张卡片。两种导入方式二选一：
#    (a) 省略 manifestSource：直接问门要 describe_operations（§2 的"保证一致"路径，推荐）
curl -s https://<host>:8443/api/cap/create_connection \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"connectionRequestId\":\"<cr-uuid>\",\"kind\":\"http\",\"target\":\"<system>\",\"endpoint\":\"http://gatekeeper-<system>:8090\",\"connectionSecret\":\"<ntgc1_...>\",\"credentialKind\":\"shared\"}"
#    (b) 给 manifestSource（http: OpenAPI 文档 URL；mcp: tools/list 端点）——从目标系统直接导入，
#        见 §9 的一致性陷阱，只在你确认门自己的 GATE_MANIFEST_FILE 与这份导入结果一致时才用：
#    -d "{...,\"manifestSource\":\"http://<system>:8080/openapi.json\"}"
#        OpenAPI 文档最多读 16 MiB（内核和门宿主都是），更大的会 502 manifest_fetch_failed，
#        原因里写明超过上限；换一份只含这个门要用的路径的文档，或手写门的清单。
#        mcp 的 tools/list 回答也最多读 16 MiB，超过同样 502（门宿主上实例不构建）。

# 4. publish_manifest —— 逐条 Operation 分类审核之前，先把导入的草稿整体或逐条看一遍（web 控制台
#    "系统接入"页的接入向导第④步——mode/blast_radius/auto_approvable 预览，见 §8）；确认无误后发布。
#    drafts 是你刚看过的草稿：list_operations 返回的 name + draftDigest（#592 起必填）。之后有草稿
#    被改过或新导入了草稿时返回 409 draft_changed，什么都不发布；重新 list_operations 看过再发：
curl -s https://<host>:8443/api/cap/list_operations \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"gatekeeperId\":\"<gk-uuid>\"}"
curl -s https://<host>:8443/api/cap/publish_manifest \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"gatekeeperId\":\"<gk-uuid>\",\"drafts\":[{\"name\":\"<op-name>\",\"draftDigest\":\"<draftDigest>\"}]}"
#    返回的 absentAnswerDrafts 是声明了「不存在」回答、留作草稿的 Operation（§6 表后）：由人确认后
#    逐个发布（控制台目录里勾选确认后点「发布」，或者带 absentAnswersReviewed）：
curl -s https://<host>:8443/api/cap/publish_operation \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"gatekeeperId\":\"<gk-uuid>\",\"name\":\"<op-name>\",\"draftDigest\":\"<draftDigest>\",\"absentAnswersReviewed\":true}"
#    返回的 credentialDrafts 是定义里带疑似凭据的 Operation（遗留 198，如描述或 example 里写了一个
#    真 token）：整批发布不替人确认，留作草稿；suspectedSecretPaths 写着在定义的哪个字段，不含值。
#    最好让门的清单去掉它；确认它不是凭据时逐个发布，带 credentialsReviewed（启用平台门的结果同样
#    带这个列表）：
#    -d "{...,\"credentialsReviewed\":true}"

# 5. connect_gatekeeper —— 授予某个用户的入口 agent 使用权（写一条 CapabilityGrant）
curl -s https://<host>:8443/api/cap/connect_gatekeeper \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"gatekeeperId\":\"<gk-uuid>\",\"principalId\":\"<target-principal-uuid>\"}"
```

`observe` 类 Operation 在第 5 步**之前**就已经能被目标用户的 `find_operations` 看到（观察不需要门
授权，`docs/runbooks/host-gatekeepers.md` §10 末段）；`execute` 类只有第 5 步之后、且目标用户下一次
（重新）签发入口 Handle 才生效。

## 8. Operation 分类审核——Web 控制台路径

"治理 → 系统接入"（`#/govern/systems`）→ 目标门 → **接入向导**（`OnboardingWizardReview.tsx`）第④
步：逐条列出导入的 Operation（数据源是 `search{objectType:'Operation'}`，不是 `list_operations`——
后者的投影函数不带 `propose_operation` 需要的 `binding`/`params_schema` 等字段），每行可预览
`mode`/`blast_radius`/`auto_approvable`/`await_decision`/参数 schema，点击提交走
`propose_operation` → `publish_operation` 两步（不提供"直接改分类"的捷径——分类决定审批边界，见
`docs/graph-ai-middle-platform-design.md` §7.10"机制与内容分离"）。

**已知内核限制（写本文档时仍成立，2026-09 已有一次修复）**：`propose_operation` 对一个仍是
`origin:'import'` 且**尚未** `publish_manifest`/`publish_operation` 发布过的草稿再次提议会
409 `conflict`（I16——该草稿不是提议者自己通过 `propose_operation` 写的）；对一个**已发布**的身份
再提议则会开一条新修订草稿（`fix/operation-revision-via-propose` 已修复这条，见
`docs/runbooks/web-console.md`"已知缺口"第 11 条的完整说明，这里不重复）。实践含义：**先
`publish_manifest` 整批发布，再对个别需要重新分类的 Operation 走 propose/publish 修订**，不要在
`publish_manifest` 之前就尝试对某一条单独 `propose_operation`。

## 9. MCP 门——已核实的一个陷阱

`create_connection{kind:'mcp', manifestSource:'<mcp端点>', credentialKind:'shared'}` **不需要**
任何前置门进程——内核自己直接调 `McpTransport.listTools` 拉取 `tools/list` 并导入
（`deploy/accept-s2/mcp/` 这个验收 fixture 就是这么接的，见 `docker-compose.yml`
`accept-s2-mcp` 服务块自己的注释）。这条路径能让 `find_operations` 命中，**但不能让实际的
`observe`/`execute` 调用工作**——`endpoint` 字段被要求非空，但它只在 `credentialKind:
'connected_account'` 时才会真的被 POST 凭证；若 `endpoint` 指向的不是一个实现了 `/gate/*` 协议的
真实门进程（而是 MCP 服务器自己的地址，如 fixture 那样），任何后续 `request_action` 都会找不到路由
（`HttpGatekeeperClient` 只认 `/gate/*`，从不直接说 MCP）。

**结论**：`manifestSource` 直连导入只适合**目录预览/快速看一眼这个 MCP server 有什么工具**；要让
它真正可用（observe/execute 都能跑），必须按 §4 起一个 `GATE_TRANSPORT_KIND: mcp,
GATE_TARGET_ENDPOINT: <mcp端点>` 的真实门实例，`endpoint` 填**这个门自己的地址**（不是 MCP
服务器本身的地址），清单走 §2 的"省略 manifestSource、直接问门要 describe_operations"这条一致
路径。

## 10. 验证

```bash
# observe 类：走一次 request_action，确认落 Fact
curl -s https://<host>:8443/api/cap/request_action \
  -H "Authorization: Bearer ${TARGET_USER_KEY}" -H 'content-type: application/json' \
  -d "{\"gatekeeperId\":\"<gk-uuid>\",\"operation\":\"<observe-operation-name>\",\"params\":{}}"
# 期望 {"ok":true,"result":{"status":"ok","data":[...],"observedFactCount":N}}

# execute 类：完整审批链，同 docs/runbooks/host-gatekeepers.md §7 的写法（request_action → 拿
# actionRequestId → approve → 轮询 get_action 到 executed）

# explain 溯源：确认新写入的 Fact 能沿 explain 追到这个门
curl -s https://<host>:8443/api/cap/explain \
  -H "Authorization: Bearer ${TARGET_USER_KEY}" -H 'content-type: application/json' \
  -d '{"nodeId":"<fact-id>"}'
```

### 10.1 自动化演练：`scripts/drill-add-gatekeeper.sh`

S3.10 交付物——把本文档 §7 request → create → publish_manifest → grant 与本节 observe 验证这五步
自动化成一个 PASS/FAIL 分明、可重复跑的脚本，对应 `docs/development-tasks.md` § S3.10 的验收句
"按「新增接入包」手册接入一个 fake 系统成功"：

```bash
cd <CODE_DIR>
sh scripts/drill-add-gatekeeper.sh
```

用的"fake 系统"就是 §9 之外这份文档里反复提到的 accept-s2 OpenAPI fixture
（`deploy/accept-s2/openapi-fixture/`；演练只用它的 `stock.get` observe Operation，另外两个 `ledger.*` 是
`accept_s2.sh` 目标场景用的测试账本，发布了但演练不碰）——不是另起一套新
fixture，与 `scripts/accept_s2.sh` 自己的 http 连接那一段共用同一对 compose 服务
（`accept-s2-openapi`/`accept-s2-http-gate`）与同一个 `${NEXTTIME_DATA}/accept-s2/http-gate/`
目录，因此**不要**与一次正在跑的 `accept_s2.sh` 并发执行（两者都会重新生成令牌并让 compose 重建
这两个容器，谁先起的就会被谁后起的顶掉——脚本自己的头部注释也记了这条）。

脚本自己新建一个 `drill-add-gatekeeper-<ts>` workspace（owner + member 两个 Principal），member
发起 `request_connection`，owner 完成 `create_connection`（`manifestSource` 指向 fixture 的
`openapi.json`，走§2 的自动导入路径）→ `publish_manifest` → `connect_gatekeeper`（把门授权给
member，不是 owner 自己），最后由 **member**（被授权的那个人，不是 owner）调用 `request_action`
观察 `stock.get`，断言 `result.status === "ok"` 且 `observedFactCount >= 1`——真的证明了这条授权
链本身生效，不只是"owner 反正什么都能调"。fixture 门是自连门（R-01）：脚本先给它签一把自己的连接密钥
（`mint_connection_secret`）再起门，`create_connection` 带同一把；它跑在平台 `control` 网络上，靠
`docker-compose.yml` 固定给 kernel 的验收夹具清单 `NEXTTIME_CONNECTION_FIXTURE_HOSTS` 通过出站目标判定
（R-27），脚本不重启 kernel。

期望输出（末尾）：
```
PASS preflight-services postgres, kernel running
PASS preflight-build accept-s2-openapi, accept-s2-http-gate images built
PASS bootstrap-workspace workspace=... owner=... key=...(redacted)
PASS bootstrap-member member=... key=...(redacted)
PASS fixtures-store-key ...
PASS fixtures-api-token bearer token generated: ...(redacted)
PASS fixtures-gate-secret the gate's own connection secret minted: ntgc1_...(redacted)
PASS fixtures-up accept-s2-openapi, accept-s2-http-gate up and healthy
PASS request-connection connectionRequestId=...
PASS create-connection gatekeeperId=... (imported stock.get from OpenAPI manifest)
PASS publish-manifest manifest published
PASS connect-gatekeeper gatekeeper granted to member ...
PASS observe-operation stock.get -> status=ok observedFactCount=1 (member observed through the granted gatekeeper)
PASS cleanup workspace retained: ...
DRILL-ADD-GATEKEEPER OK
```
任何一步失败都打印 `FAIL <step> <detail>` 到 stderr 并以非零退出。默认跑完会 `docker compose
--profile accept-s2 stop accept-s2-openapi accept-s2-http-gate`（不影响 §4/§5 起的其它门实例，
只停这两个 fixture 容器）；创建的 workspace 按 accept_s1.sh/accept_s2.sh 同样的约定保留作审计
轨迹，`sh scripts/delete-workspaces-matching.sh '^drill-add-gatekeeper' --yes` 定期清理。想跑完
之后保留 fixture 容器方便手动继续探查，加 `--keep`。

### 10.2 接入演练：`scripts/drill-connect-ssh.sh`

照启动器给的清单接一个假的 SSH 系统，逐字执行，不多补一步（遗留 1185）：脚本从内核镜像里取
`packagedGateDeployment` 的原文，只替换清单要求替换的三个占位符，跑准备命令、核对打印出来的主机指纹、把公钥加到目标
账户、写三个文件、启动；然后管理员启用、owner 接入并授权、成员做第一次只读调用，必须成功。清单缺一步，这里就红。之后脚本把策略清空、重启门：平台必须显示「配置不全」并列出被拒的
操作，策略放回去再重启后恢复「健康」；策略没配好的门显示健康，这里也红。

```bash
sh scripts/drill-connect-ssh.sh --disposable-host [--keep]
```

只在一次性主机或本地整套服务上跑：它写 `docker-compose.override.yml`，并在平台目录里留下一条门实例记录，所以不带
`--disposable-host` 就拒绝，已经有叠加文件时也拒绝。staging 预演在 apply 之后自动跑它（`staging-rehearsal.md` §2）。

## 11. 回滚

```bash
# 撤销某个用户的授权（不删除门本身）：
curl -s https://<host>:8443/api/cap/revoke_capability \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"grantId":"<grant-id-from-connect_gatekeeper-result>"}'

# 弃用某个已发布的 Operation（不影响门实例本身与其它 Operation）：
curl -s https://<host>:8443/api/cap/deprecate_operation \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"gatekeeperId":"<gk-uuid>","name":"<operation-name>"}'

# 彻底下线门服务（数据留存，与 docs/runbooks/host-bootstrap.md"删除 Workspace"不是一回事——
# 这里不删任何 Workspace/图数据，只是停止/移除这一个门容器与它的 compose 服务定义）：
docker compose stop gatekeeper-<system>
docker compose rm -f gatekeeper-<system>
# 然后从叠加文件（§4.1）里删掉这个服务块，再删 <NEXTTIME_DATA> 下 config/gatekeepers/<system>、secrets/gatekeepers/<system>，
# ssh 门还要从目标账户的 authorized_keys 里删掉它的公钥
```
门实例本身在图里留下的 Gatekeeper/Operation 对象、已产生的 Fact/ActionRequest/AuditRecord 均不会
被这几步删除——design §12"审计 append-only"，这是刻意的。

### 11.1 撤销一次错误的"关联"（S8 W2-K2，leftover 73）

`enable_gate_instance` 现在按 `endpoint`（内核实际调用的门地址）在本工作区找已有 Gatekeeper：
恰好一个匹配就**关联**它（不新建 Gatekeeper/ConnectedSystem，只导入并发布该实例 announce 的、
这个 Gatekeeper 还没有的 Operation），结果带 `linkedExisting: true` 与 `drift`（列出 name/target/
transportKind 里和实例不一致的字段，仅供参考，从不自动改写）。多个匹配则拒绝
`ambiguous_existing_gatekeeper`，什么都不写；建议先点"在本工作区启用"之前用 `preview_gate_instance_
enable{gateId}` 预览（§4b "能力与策略（工作区侧）"的确认步骤）——同样的关联判断、同样的清单解析，
不写任何东西，console 的确认弹窗即用它。

**关联错了（比如以为会新建，结果关联到了不该关联的旧注册）**，撤销分两层，取决于要退多远：

```bash
# 层 1（通常够用）：只撤销"这个工作区启用了这个门实例"这件事——删 workspace_gate_links 一行。
# 占位符：<workspace-id> <gate-id>；从 list_available_gate_instances/get_gate_instance 的
# gatekeeperId、或本文档 §7 走 create_connection 时的 gk-uuid 对应确认。
delete from workspace_gate_links where workspace_id = '<workspace-id>' and gate_id = '<gate-id>';
```

这一行删除**之后**：
- 这个工作区的"系统接入"页不再显示这个门实例已启用（`list_available_gate_instances` 的
  `gatekeeperId` 变回 `null`），成员也读不到这个 Gatekeeper 的 `trust`/deny-list 实时联动
  （`readGateLinkPolicy` 找不到这行）。
- **`enable_gate_instance` 这次调用导入并发布的 Operation 不会被撤销**——它们已经是这个
  Gatekeeper 名下 `published` 状态的 Operation，仍然在能力目录里可见、可被已有 Grant 使用。按
  §11 顶部的方式逐条 `deprecate_operation` 停用它们（弃用不影响门实例本身或其它 Operation）；
  想连它们撤销的 Grant 一起清理，先 `list_grants` 找到指向这个 Gatekeeper 的行，再
  `revoke_capability`。
- **Gatekeeper/ConnectedSystem Object 本身不受影响**——关联从不新建也不删除它们（design 的
  append-only 审计边界同 §11 顶部）；如果关联对象是旧路径注册的那一个，它继续是原来那个
  Gatekeeper，其它可能已经指向它的 Grant/Operation 都不受这一步影响。
- 再次点"在本工作区启用"（或再调 `enable_gate_instance`）会重新走一次关联判断——`endpoint`
  没变，通常还是关联回同一个 Gatekeeper（这次是 `imported`/`published` 全部落空，因为上次已经
  导入过的 Operation 现在是 `published`，`skippedOperationNames` 会列出它们）。

```bash
# 层 2（很少需要）：连关联到的 Gatekeeper 本身也不想要了。内核没有删除一个 Gatekeeper Object 的
# 能力（design §12 append-only）——这不是"删除"，是让它在治理上失效：撤销所有指向它的 Grant，
# 弃用它名下所有 published 的 Operation，工作区的人和 agent 就再也调不动它，即使 Object 还在。
```

**什么时候需要层 2**：`drift` 显示这次关联到的其实不是预期的那个 Gatekeeper（比如两次部署撞了
同一个 `endpoint`，凑巧关联到了别的系统）——先层 1 撤销这次的启用，确认清楚哪个 Gatekeeper 是
真正想要的之后，`create_connection`（§7）或走 §4/§4b 正常接入自己的那一份。

## 12. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `describe_operations` 返回空数组 | `GATE_MANIFEST_FILE` 没设置或路径不对——`loadManifest(undefined)` 直接返回 `[]`（`packages/gatekeeper-base/src/index.ts`），不会报错 | 确认 compose 服务块的 `GATE_MANIFEST_FILE` 与实际挂载路径一致 |
| `find_operations` 命中，但 `request_action` 对同一个 Operation 报 `OperationNotFoundError`/门返回 404 | §9 的陷阱——图里的 Operation 是从 `manifestSource` 导入的，门自己的 `GATE_MANIFEST_FILE` 里没有同名条目 | 让门自己也加载同一份清单（§4 步骤 1，`GATE_MANIFEST_FILE` 指向和导入源一致的文件），或改用省略 `manifestSource` 的导入路径 |
| ssh 门显示「配置不全」，读取报 403 `operation_refused`，写着 `command classifies as unclassified` | 门没有命令策略，或没有一条 `observe` 规则匹配这条命令（§4b）；页面列出了是哪些操作 | 在 `config/gatekeepers/<system>/policy.json` 里补上规则，服务块里设 `GATE_SSH_POLICY_FILE: /data/config/policy.json`，再跑一次清单的启动命令；只改了策略文件就 `docker compose restart gatekeeper-<system>`。不用重新登记或重新授权 |
| ssh 门不断重启，日志有 `GATE_SSH_POLICY_FILE: rule N …` | 策略文件第 N 条规则写错了（`mode`、`blastRadius`、`pattern` 或 `autoApprovable`，§4b） | 按日志写的字段改那一条，门下次重启自己恢复 |
| ssh 门不断重启，日志有 `GATE_SSH_POLICY_FILE: not valid JSON` 或 `the file could not be read` | 策略文件整个不是合法 JSON（少逗号、多逗号、有注释），或路径、权限不对 | 改好文件，或核对服务块里的路径和挂载，门下次重启自己恢复 |
| 起门时 `no such service: gatekeeper-<system>` | compose 没读到叠加文件：检出目录里没有链接，或 `.env` 设了 `COMPOSE_FILE` 而没有加上它（§4.1） | 建链接，或在 `COMPOSE_FILE` 末尾加 `:docker-compose.override.yml` |
| 门服务一直重启循环，日志里有 `NODE_TLS_REJECT_UNAUTHORIZED` 相关警告后进程退出 | `fix/gate-protocol-hardening` 后门在启动阶段检测到这个变量直接拒绝启动 | 按 `docs/runbooks/host-gatekeepers.md` §11.1 用 `GATE_TLS_CA_FILE`/`GATE_TLS_SERVERNAME`，不要关闭证书校验 |
| `create_connection` 一直 `manifest_fetch_failed`/`gatekeeper_timeout` | `endpoint`/`manifestSource` 不可达，或门还没起（`docker compose ps gatekeeper-<system>`） | 先按 §4 步骤 4 单独验证门自己的 `/gate/health`/`describe_operations`，确认门本身没问题再重试 `create_connection` |
| 想设置"默认要审、owner 可以一键设为总是允许"，结果 `set_auto_approved_action_kind` 之后仍然每次都要审 | Operation 发布时 `auto_approvable` 写成了 `false`——见 §6 表格 | 改清单把该 Operation 的 `auto_approvable` 设为 `true`，走 `propose_operation`/`publish_operation` 发一个修订版本（§8），再对新版本的请求勾一次「总是允许」 |
| 「总是允许」过一段时间后又开始要审批，策略表里那一行显示「已暂停」 | 遗留 218：规则只允许勾选时的定义；之后发布了定义不同的修订，或调高了影响 | 看过新版本后，owner 在「模型与配额」策略表该行点「重新确认」，或在审批队列里批准一条新版本的请求时再勾「总是允许」 |
| `observe_operation` / `request_action` 报 409 `operation_definition_mismatch` | 门运行的定义与工作区发布的不同（§2）：门的清单在发布后改了，或 `manifestSource` 导入的副本与门自己的 `GATE_MANIFEST_FILE` 不一致 | 平台门：管理员确认门宣告的清单 → 工作区「刷新治理字段」（`refresh_operation_governance`）为定义变了的 Operation 开修订草稿 → owner 发布它；自连门：系统抽屉「重新读取门的清单」（`preview_gatekeeper_resync` → `refresh_operation_governance`）按门现在运行的清单为定义变了的 Operation 开修订草稿、把门新增的 Operation 导入为草稿 → owner 发布（遗留 214；不要重新接入，那会建出第二个 Gatekeeper） |
| `publish_operation` 报 400 `gate_owned_params`，或 `publish_manifest` / 启用结果的 `gateOwnedParamDrafts` 非空 | 清单给 `http` Operation 声明了门拥有的参数（身份 / 账号 / 路由类请求头、query 里的凭据、cookie、覆盖 binding 自带 query 的参数），门对这类参数每次调用都拒绝（遗留 J） | 从 `params_schema` 删掉这些参数（门用它自己配置的凭据认证，binding 自带的 query 不再声明为参数）；平台门改清单后经确认与刷新，草稿按新宣告重写，再发布 |
| `propose_operation` 报 409 `conflict` | 目标 Operation 还是 `origin:'import'` 且从未 `publish_manifest`/`publish_operation` 过（I16） | 先 `publish_manifest` 把它变成 `published`，再对已发布身份提议修订（§8） |
