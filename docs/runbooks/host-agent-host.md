# Runbook：host-agent-host（agent-host 事件桥 + 内核真正的 AgentRuntime）

对应任务：development-tasks.md § S1.5（本 runbook 覆盖后半：agent-host 事件桥、内核侧
`AgentHostRuntime`、假 LLM 上游）。前置：`docs/runbooks/host-worker-runtime.md`（S1.5a，前半——
`worker-runtime` 镜像与 `worker-supervisor` 常驻模式必须已经过主机验收）。占位符取值见
`docs/private/`（不入库）。

## 1. 目的

`packages/agent-host` 是纯事件桥：向 `worker-supervisor` 申请/复用某用户的入口容器、attach 到它
的 stdio（Docker Engine API——fix/socket-proxy-and-backup-user 后经 `docker-socket-proxy`
`DOCKER_HOST=tcp://docker-socket-proxy:2375`；`DOCKER_SOCKET_PATH` 只读挂载仍是测试/无 compose
场景的兜底，见 `container-io.ts` 自己的模块注释）、把 pi 的 RPC stdout 翻译成平台
`AgentRuntimeEvent` 词表（唯一的翻译点：`packages/agent-host/src/bridge.ts`）、经一条长连接
WebSocket（`/internal/agent-host`）转发给内核。内核侧 `AgentHostRuntime`
（`packages/kernel/src/application/host-bridge/agent-host-runtime.ts`）实现 `AgentRuntime`
端口，为每个 Turn 申请/复用入口 Handle 并发 `startTurn`/`stopTurn` 命令。

`deploy/fake-llm` 是一个确定性的 OpenAI 兼容假上游（`config/llm-providers.fake.example.yaml`），
让整条链路（kernel → agent-host → 容器里的 pi → llm-proxy → fake-llm）不需要任何真实 provider key
就能跑通端到端对话——这正是本任务验收要用到的路径。

## 2. 契约摘要

### 2.1 kernel ⇄ agent-host（WebSocket `/internal/agent-host`）

内核不发布任何主机端口（设计文档 §11），但同时在 `control`/`workers` 两个网络上监听——"只在
`control` 可达"因此并不成立，任何 Worker 容器同样能连到这个升级端点。这个握手现在要求
`Authorization: Bearer <agent-host 自己的 internal-plane 凭证>`（fix/internal-plane-auth，2026-09；
R-03 起按服务分开：`@nexttime/shared` 的 `internal-token.ts`，`packages/kernel/src/interfaces/internal-auth`
校验，这条路由只认 agent-host 的凭证），并额外拒绝来自 `NEXTTIME_SUBNET_WORKERS` 的连接（即使凭证
正确）——与 `/internal/llm-usage`、`/internal/handle-revocations` 同一份守卫。已有一条连接在线时，第二条
连接被拒（close 1013），不再顶替第一条；内核随即 ping 在线那条，不回 pong 就断开它，所以 agent-host
真正重启后（旧连接半开）随后的某次重连就能连上。被 1013 拒绝时 agent-host 按指数退避重试（上限 30 秒，
日志 `kernel-link: refused`），不会每 500 ms 重试一次。Schema 定义在
`@nexttime/shared` 的 `agent-host-protocol.ts`（kernel 与 agent-host 共享同一份，不会漂移）。

agent-host → kernel：
- `{"type":"hello","instanceId":"<uuid>"}`：每次连接建立后立即发送。`instanceId` 是 agent-host
  **进程**级别（不是每次连接）生成一次的 `randomUUID()`——kernel 用它区分"同一进程的重连"（网络
  抖动，不打扰任何仍在跑的 Turn）与"进程真的重启了"（放弃所有它认为还 active 的 Turn，标记
  `interrupted`，因为不会再有任何事件回报了）。
- `{"type":"turnAccepted","turnId":"..."}`：agent-host 已经真正拿到 pi 自己对 `prompt` 命令的
  `success:true` 确认（不是"字节写进了 stdin"这么弱的信号）。
- `{"type":"turnRejected","turnId":"...","reason":"..."}`
- `{"type":"runtimeEvent","event":{...}}`：`event` 就是 `AgentRuntimeEvent`
  （`textDelta`/`toolCallStarted`/`toolCallEnded`/`message`/`turnEnded`）。
- `{"type":"turnUnknown","turnId":"..."}`（R-56）：对一个 agent-host 没有记录的 Turn 的 `stopTurn`
  的回答（它已经结束、`turnEnded` 却没到内核，或 `startTurn` 根本没到 agent-host）；内核据此把仍在
  跟踪的这个 Turn 以 `interrupted` 结束，Chat 不会因此卡住。
- 除 `hello` 外每帧都带 `seq`（R-56，同一进程内从 1 递增）：agent-host 保留内核尚未 `ack` 的帧，每次
  重连发完 `hello` 后按序重发；内核按 `seq` 去重，所以 WS 抖动（包括写进半开连接的帧）不再丢掉
  Turn 的最后一条回答和 `turnEnded`。每个 Turn 保留的帧有上限（256，超出先丢最早的流式增量，再丢最早
  的 `message`，`turnEnded`/`turnAccepted`/`turnRejected` 不丢）。agent-host 每 15 秒 ping 内核，上一个
  ping 没回 pong 就断开重连（日志 `kernel-link: no pong`）。agent-host **进程重启**会丢掉保留的帧——
  内核看到新的 `instanceId` 后把这些 Turn 标 `interrupted`（不变）。

kernel → agent-host：
- `{"type":"startTurn","workspaceId","chatId","turnId","principalId","prompt","handle","kernelLlmUrl","systemPrompt"?,"model"?}`
  ——`handle` 是刚签发/复用的入口 Capability Handle，两端都绝不记日志；只经这一条命令从 kernel 流向
  agent-host 再流向 `worker-supervisor` 的 `/resident/spawn` 请求体，再到容器 env。`systemPrompt`/
  `model`（S2.6）是 `AgentHostRuntime.startTurn` 每次都新查一次该工作区当前已发布的 `kind=entry`
  WorkerDefinition 解出来的——**工作区怎么设置自己的入口模型**：`create-workspace --entry-model
  <provider/id>` 在种子 v1 时设置；之后任何时候，owner 经 `propose_worker_definition`（`kind:
  'entry'`，`definition.model` 字段）+ `publish_worker_definition` 发布一个新版本即可切换（`docs/
  development-tasks.md` S2.6 `accept_s1.sh` 的 `entry-worker-definition-propose-v2`/`-publish-v2`
  两步就是在做同一件事，只是那两步没有传 `model`）。没有发布过、或这次查询失败，这两个字段就都不
  出现在帧里——agent-host 原样透传给 `worker-supervisor`，后者落到 `entrypoint.sh` 的静态兜底
  prompt 与 pi 自己的默认模型选择，从不因为这次解析失败而拒绝这个 Turn。
- `{"type":"stopTurn","turnId","principalId"}`（R-56：链路断开期间发不出去的停止，同一 agent-host
  重连发 `hello` 后内核会再发一次）
- `{"type":"ack","seq"}`（R-56）：内核已收到 `seq` 及之前的全部帧（累计确认）。

### 2.2 pi 事件 → 平台事件映射表（唯一翻译点：`packages/agent-host/src/bridge.ts`）

验证依据（非凭空猜测——见 bridge.ts 自己的模块注释引用的具体源码路径）：
`pi-0.84.4/packages/coding-agent/docs/rpc.md`、`.../src/modes/rpc/{rpc-mode,rpc-types}.ts`，以及
本仓库 `packages/platform-extension/src/modes/entry.ts`（同一份事件流的另一个消费者，其
`agent_start`/`agent_settled` 定义"一个平台 Turn"的先例，本模块照抄同一约定）。升级到 pi 0.87.1
时已用真实 `pi --mode rpc` 进程复核（`docs/runbooks/pi-upgrade.md` §2.1）：下表每一行不变；0.87.1
在首轮开头多一对 `role: system` 的 `message_start`/`message_end`（系统提示进 transcript），按
下表 `message_end` 行"`role` 非 assistant 一律丢弃"处理。升级到 0.99.2 时同样复核（`pi-upgrade.md`
§2.4）：事件序列与翻译结果逐条不变，只是 `prompt` 的成功响应多了 `data.disposition`，本模块不读。升级到 1.1.0
（§2.5，开发机与 worker-runtime 镜像内各跑一遍）同样逐条不变，只多了 `agent_settled.aborted` 与
`tool_execution_end.durationMs`，本模块都不读。升级到 1.11.0（§2.7）事件序列仍逐条不变；多出的 `usage.cost.totalFromProvider`、
系统消息的 `sections.model`，以及调用工具的助手消息在 `message_start` 时 `content` 为空，本模块都不读。

| pi RPC 事件 | 平台事件 | 备注 |
|---|---|---|
| `message_update` 且 `assistantMessageEvent.type==='text_delta'` | `textDelta` | 其余 sub-type（`thinking_*`/`toolcall_*`/`text_start`/`text_end`）丢弃 |
| `tool_execution_start` | `toolCallStarted` | |
| `tool_execution_end` | `toolCallEnded` | |
| `message_end` 且 `message.role==='assistant'` 且有文本 | `message {role:'assistant'}` | 纯 tool-call、无文本的助手消息不落库；`role` 非 assistant（`user`/`toolResult`/`bashExecution`）一律丢弃——`FakeAgentRuntime`（S1.4）也从不发 `role:'tool'`，两个 runtime 的持久化历史形状保持一致 |
| `agent_settled` | `turnEnded`（`completed` 或 `interrupted`，取决于 host.ts 是否记录过 `stopTurn`） | 不是 `agent_end`——同一个 Turn 内可能有多次 `agent_end`（自动重试/自动压缩/排队续问） |
| `{"type":"response","command":"prompt","id":<turnId>,"success":...}` | `turnAccepted` / `turnRejected` | 不算进 bridge.ts 的翻译表——由 `host.ts` 直接处理这条 pi 自己的确认帧，因为它是"这条 prompt 命令"的响应，不是事件流 |
| `extension_error` | （无平台事件，仅记日志） | |
| 其余（`agent_start`/`turn_start`/`turn_end`/`message_start`/`bash_execution_update`/`queue_update`/`compaction_*`/`auto_retry_*`/`summarization_retry_*`/`extension_ui_request`） | 丢弃 | S1 平台词表没有对应槽位 |

### 2.3 agent-host 自身的编排

- 每个 principal 至多一个 in-flight Turn（`host.ts`）：pi RPC 一个进程一次只能跑一个 prompt
  （没有 `streamingBehavior` 就会被拒），一个入口容器就是一个用户的一个 pi 进程——同一用户第二个
  Chat 并发发消息会被直接 `turnRejected`（reason 明确写出原因），不会破坏第一个 Turn 的事件归属。
  这是本任务的已知限制，不是本任务或之前任何 S1 任务解决的"一个入口容器怎么服务多个并发 Chat"
  问题——留给以后。
- 每个 `startTurn` 都调用一次 `POST /resident/spawn`（幂等——复用在跑的容器，或在容器已死时重建，
  这正是"崩溃自动重拉"）+ 一次 `POST /resident/:principalId/touch`（best-effort，spawn 本身也已经
  刷新了空闲计时，touch 失败不阻塞 Turn）。
- 容器 stdio attach 崩溃/被 `docker kill`：mid-turn 触发 `turnEnded {status:'interrupted'}`；下次
  `startTurn` 重新 spawn + 重新 attach（因为 supervisor 返回了不同的 `containerId`）。

## 3. 主机验收步骤

```bash
cd <CODE_DIR>
fetch origin
checkout task/s1-5b-agent-host
docker compose build kernel agent-host llm-proxy fake-llm
```

准备（host-only 配置，绝不提交进仓库）：

```bash
cp config/llm-providers.fake.example.yaml "${NEXTTIME_DATA}/config/llm-providers.yaml"
printf 'fake' | sudo tee "${NEXTTIME_DATA}/secrets/llm-provider-keys/FAKE_LLM_API_KEY" >/dev/null   # R-24：key 文件
sudo NEXTTIME_DATA="${NEXTTIME_DATA}" sh scripts/host-env-init.sh   # 0640、组 10001
make gen-models   # 容器化生成 models.json——见 Makefile 自己的注释；本机不需要 corepack/node
```

（这一手动切换只对本节这种手工主机验收流程还有效——`scripts/accept_s1.sh`/`accept_s2.sh`/
`accept_s3.sh` 不再需要它：验收脚本自己经 `deploy/accept/docker-compose.fake.yml` 切到 fake
provider，并在退出时恢复生产配置，见 `docs/runbooks/accept-s1.md` §1。）

起服务（`AGENT_RUNTIME=agent-host` 现在是 compose 默认值——见 docker-compose.yml 的 `kernel`
服务；仍可用 `.env` 里的 `AGENT_RUNTIME=fake` 切回旧行为）：

```bash
docker compose --profile test up -d fake-llm llm-proxy egress-proxy worker-supervisor agent-host
docker compose up -d kernel
docker compose ps
```

Bootstrap 一个 workspace 与两个用户，逐条驱动 WS 协议（`authenticate → new_chat → subscribe_chat →
send_chat_message → 观察 chat.stream/chat.message/chat.metadata`），验证隔离、`docker kill` 续聊、
`llm_usage` 落库、`explain` 溯源——具体命令与实测结果记在 `docs/private/host-s1-5b-<date>.md`
（不入库；见 PR body）。

## 4. 已知偏离 / 假设（详见 PR body "假设与偏离"）

- **worker-supervisor 保持不动**：容器 stdio attach 放在 agent-host 自己（当时是只读挂载
  `DOCKER_SOCKET_PATH`；fix/socket-proxy-and-backup-user 之后是 `DOCKER_HOST=tcp://docker-
  socket-proxy:2375`，见下一条），没有给 `worker-supervisor` 新增
  `/resident/:principalId/attach` 端点——理由见 `packages/agent-host/src/container-io.ts` 模块
  注释：保持已经过 S1.5a 主机验收的 `worker-supervisor` 完全不动，代价（当时）是两个组件都直接摸
  docker.sock（agent-host 只读挂载、只做 attach，不 create/start/stop 容器）。
- **更新（fix/socket-proxy-and-backup-user）：两个组件都直接摸 docker.sock 已不再成立**——两者
  现在都经同一个 `docker-socket-proxy`（新 `dockerapi` 网络）访问 Engine API，都不再直接挂载
  `/var/run/docker.sock`；上一条"代价是两个组件都摸 docker.sock"这句本身仍保留作为历史记录，但
  已被这个修复取代——见 `docker-compose.yml` 该服务自己的注释（含端点清单与每个 env flag 的理由）
  与 `docs/runbooks/backup-restore.md`。
- **入口 Session 的 Principal**：`AgentHostRuntime.ensureEntrySession` 让 `kind='entry'` 会话的
  `principal_id` 就是那个人类 Principal 自己（照抄 `kind='web'` 会话的既有做法），没有为"这个用户
  的入口 agent 实例"单独铸造一个 `kind='agent'` Principal——`packages/shared/src/enums.ts` 里
  `agent` 这个 Principal kind 的字面定义确实是"一个 WorkerRun 或一个入口 agent 实例"，但铸造这个
  身份需要新的建模决策（它自己的 role、创建时机），不在本任务单方面决定的范围内，留给以后。
- **`KERNEL_LLM_URL` 出现两次**：`startTurn` 命令自带 `kernelLlmUrl` 字段（kernel 自己配置的
  值），agent-host 自己的 env 也有一份同名 `KERNEL_LLM_URL`（仅作兜底默认值，实际以命令里的值为
  准）——两处都留着是为了同时满足协议文字（点 1 给的 JSON 形状）与 agent-host 环境变量清单（"只有
  这四个"）两份措辞，见 `packages/agent-host/src/host.ts` 的 `HostOptions.defaultKernelLlmUrl`
  文档注释。
- **`prompt` 的确认口径**：agent-host 不是"字节写进容器 stdin 就算 accepted"，而是等 pi 自己对
  那条 `prompt` 命令（用 `id=turnId` 关联）的 `{"success":true}` 响应——更贴近"pi 真的接受了这个
  提示"，代价是多一跳往返，仍在内核侧 60s 的 `turnAccepted` 超时预算内（`AgentHostRuntime` 的
  `turnAcceptedTimeoutMs`：agent-host 的 30s 起容器预算加 30s pi 启动余量，`@nexttime/shared` 的
  `AGENT_HOST_SPAWN_TIMEOUT_MS + AGENT_HOST_TURN_STARTUP_MS`；R-55 之前两者都是 30s，起容器慢一点就会
  先被判 `failed`、随后 agent 仍然作答。超时时内核还会发 `stopTurn`，agent-host 不会再跑它）。
