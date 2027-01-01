# Runbook：pi-upgrade（pi 版本升级契约）

对应任务：development-tasks.md § S3.10（"升级 pi 版本（契约测试流程）"，本手册即该条交付物）与
§ S3.15（"pi 升级契约与漂移检测"，本手册连同 §6/§7 描述的自动化是该条的交付物）。回答的问题是
"pi agent 解耦，可以跟随主线更新吗"——本手册把答案变成一份可执行流程：耦合面清单、单一版本源、
升级步骤、兼容性测试清单、漂移检测、回滚。

前置阅读：根目录 `pi.version`；`packages/platform-extension/src/{index,modes/entry,
modes/worker}.ts`；`deploy/worker-runtime/{Dockerfile,entrypoint.sh}`；
`packages/agent-host/src/bridge.ts`。

## 1. 现状：pi 是怎么被锁住的

`@earendil-works/pi-coding-agent`（以及配套的 `@earendil-works/pi-ai`）当前锁定 **1.11.0**（2026-12
从 1.1.0 升上来，核对记录见 2.7；之前 0.99.2 → 1.1.0 见 2.5、0.87.1 → 0.99.2 见 2.4、0.84.4 → 0.87.1 见 2.1），精确版本号（不是 `^1.11.0`），原因见
`docs/development-tasks.md` §0.3。这不是随意的保守——pi 没有
稳定的公开 ABI 承诺，本仓库依赖它的 CLI flag 名字、RPC 事件词表、扩展 hook 名字、`models.json`
schema、Agent Skills 校验规则等一整套*未版本化的行为契约*，其中一部分是读 pi 自己的源码验证出来
的（Dockerfile 与 `bridge.ts` 的头部注释逐条列了验证过的源文件路径），不是读它的公开文档猜的。

"冻结"和"锁定"是两回事：锁定一个精确版本没问题，冻结是指*没有人知道升级要改哪些地方、升级坏了怎么
知道、升级失败了怎么回退*。S3.10 修的是后者，不改前者——那个 PR 不升级 pi，只交付契约、检测、
自动化；按本手册走完的升级依次是 0.84.4 → 0.87.1、0.87.1 → 0.99.2、0.99.2 → 1.1.0、1.1.0 → 1.11.0。

## 2. 耦合面清单

下表是本仓库里每一处依赖 pi *具体行为*（而不只是把它当一个黑盒子进程跑）的位置。"覆盖它的测试/
校验"一栏空白或标注"人工"的行，是升级时必须手工走一遍主机验收的地方——这正是本清单存在的意义：
升级前先把这张表过一遍，而不是等生产环境炸了才发现某个 flag 改名了。

| 文件/位置 | 用到的 pi API / flag / 格式 | 变更后果 | 覆盖它的测试/校验 |
|---|---|---|---|
| `packages/platform-extension/package.json` | `dependencies["@earendil-works/pi-coding-agent"]`、`devDependencies["@earendil-works/pi-ai"]` 精确版本号 | 两者不同步会导致类型定义（编译期）与运行时安装的版本（容器内）不一致 | `scripts/check-pi-version-consistency.sh`（`pnpm ci:guards`） |
| `packages/platform-extension/src/index.ts` | 默认导出签名 `(pi: ExtensionAPI) => void`（pi 扩展加载约定：`pi -e <path>` 对每个扩展模块调用一次其默认导出） | pi 改扩展加载约定（比如改成要求具名导出）会让整个扩展在容器启动时直接报错退出 | `index.test.ts`（假 `ExtensionAPI` 桩）+ `entry.sdk.test.ts`/`worker.sdk.test.ts`（真实 pi SDK 通过 `additionalExtensionPaths` 加载真实模块） |
| `packages/platform-extension/src/modes/{entry,worker}.ts`、`modes/gate-tool-projection.ts` | `ExtensionAPI.registerTool`（含 `session_start` 之后的注册，见 2.3）；`getActiveTools`/`getAllTools`/`setActiveTools`（入口逐轮工具投射，2.3）；`pi.on(event, handler)` 的事件名 `session_start`/`input`/`before_agent_start`/`context`/`agent_start`/`agent_end`/`agent_settled` 与各自 payload 形状；`ToolDefinition.execute()` 的返回契约（`{content, details, terminate?}`，抛出即映射为 `isError:true`）；`pi.appendEntry`；`pi.sendUserMessage`；`ExtensionContext.hasUI`/`ui.notify`/`sessionManager.getSessionFile` | 任一 hook 改名/去掉，或 `execute()` 返回契约变化，entry/worker 两种模式的工具注册与生命周期整体失效——这是耦合面里*最大*的一块 | `modes/entry.test.ts`/`modes/worker.test.ts`（假桩）+ `entry.sdk.test.ts`/`worker.sdk.test.ts`（真实 SDK，唯一能证明 pi 真的把 `execute()` 的 throw 映射成 `isError:true`、`context` 消息真的不落盘的测试） |
| `packages/platform-extension/src/tool-schema.ts` | 假设 pi 的 `ToolDefinition.parameters`（typebox `TSchema`）在运行时只是被当 JSON-Schema 形状的普通对象读（`.type`/`.properties`/`.required`），从不针对 typebox 的 `Kind` symbol 做校验；0.86.0 起注册时额外要求 `parameters` 是非 null、非数组的对象（`core/extensions/loader.js` `registerTool`，否则抛错）——`toToolParameters`/`gateToolParameters` 恒产出 object schema | pi 若开始严格校验 typebox schema，每一个用 `zod-to-json-schema` 转换出来、cast 成 `TSchema` 的工具（`report_result` 等）会在注册时报错 | 间接由 `entry.sdk.test.ts`/`worker.sdk.test.ts` 覆盖（真实工具注册+调用会触发真实校验路径） |
| `packages/platform-extension/src/{entry,worker}.sdk.test.ts` | 直接 import pi SDK 面：`createAgentSession`、`DefaultResourceLoader`、`ModelRuntime`（含 `.create`/`.registerProvider`）、`SessionManager`、`SettingsManager`、`additionalExtensionPaths`/`noExtensions` 选项、`session.subscribe`/`.prompt`/`.messages`/`.agent.state.tools`/`.dispose`、`AgentSessionEvent`（`tool_execution_end` 的 `isError`/`result`/`toolName`）；`@earendil-works/pi-ai` 的 `InMemoryCredentialStore`、`Context` 类型、`pi-ai/compat` 的 `registerFauxProvider`/`fauxAssistantMessage`/`fauxToolCall` | 这两个文件本身**就是**"pi 有没有变"的探针——任何一个具名导出被改名/删除，这两个测试直接编译或运行失败，不会静默通过 | 就是它们自己（`pnpm --filter @nexttime/platform-extension test`，也是 `pi-drift.yml` 每晚对 `@latest` 跑的那两个文件） |
| `worker.sdk.test.ts` 里记录的一个真实坑 | `createAgentSession()` 本身不触发 pi 的 `session_start` 事件——那是 `AgentSession.bindExtensions(bindings)` 内部才 `emit` 的；worker 模式的自驱动机制（`pi.sendUserMessage` 在 `session_start` 里调用）必须显式 `await session.bindExtensions({mode:'rpc'})` 才会真的跑起来（`docs/development-tasks.md` 行~691 已记录） | pi 若改变 `bindExtensions` 的签名或触发时机，worker 模式在真实 RPC 进程里可能仍然工作（因为真实 CLI 会调 `bindExtensions`），但这个测试可能测不出问题——升级时需要手工确认这条注释是否还成立 | `worker.sdk.test.ts`（部分——见左侧说明，测试本身依赖这个行为，不是独立校验它） |
| `deploy/worker-runtime/Dockerfile` + `deploy/worker-runtime/pi/` | 安装：`deploy/worker-runtime/pi/{package.json,package-lock.json}` 经 `npm ci --omit=dev --ignore-scripts` 装进 `/opt/pi`，`/usr/local/bin/pi` 软链（1.1.0 起；此前是 `npm install -g`，靠 pi 自带的 shrinkwrap 钉传递依赖，1.0.1 去掉了 shrinkwrap，见 2.5）；CLI flags `--mode rpc`/`--session-dir <dir>`/`-e <path>`/`--system-prompt <path-or-text>`（**没有** `--system-prompt-file`，靠 `resolvePromptInput` 在路径存在时按文件内容读取）；`getAgentDir()`/`PI_CODING_AGENT_DIR`/`getModelsPath()` = `<agentDir>/models.json`；白名单启动用的 `--no-context-files`/`--no-extensions`/`--no-skills`/`--no-prompt-templates`/`--no-themes`/`--no-mcp`/`--no-approve`/`--append-system-prompt ""` 与 `--skill <dir>`（2.6）；内置工具集 bash/edit/find/grep/ls/powershell/read/write，没传任何 `--tools`/`--no-tools`/`--no-builtin-tools`/`--exclude-tools` 时 pi 的默认*激活*集是 `read`/`bash`/`edit`/`write`（`core/sdk.js` `defaultActiveToolNames`，0.84.4 与 0.87.1 相同；0.99.2 移到 `core/settings-manager.js` `DEFAULT_TOOL_NAMES`，值不变；find/grep/ls 经 bash 使用——本表此前写"全开"不准确，0.87.1 核对时更正）；0.99 起 CLI 默认加载内置扩展 `codemode`/`tool-search`/`mcp`，它们注册的 `codemode`/`tool_search` 工具 `defaultActive: false`，不写进 `defaultTools` 就不激活（见 2.4） | pi 改任一 flag 名、去掉 `--system-prompt` 的"路径存在则读文件"回退、改 agent-dir 解析、改默认工具集——容器启动失败或工具集意外变化；新增一种自动发现的资源而 entrypoint 没有关掉它——平台之外的指令、扩展或工具混进智能体 | **人工**：`docs/runbooks/host-worker-runtime.md`（`docker run --rm nexttime-ai-worker-runtime pi --version`、容器内工具可用性）；镜像构建时自检 pi 的 `find` / `grep` 能离线跑（`deploy/worker-runtime/selfcheck-search-tools.mjs`，见 2.2），其余镜像内行为无自动化测试（需要真实 Docker，仅主机验收覆盖）。flag 与资源发现由 `runtime-whitelist.test.ts` 覆盖（真实 `entrypoint.sh` + 锁定版本的真实 pi CLI，2.6；`pi-drift.yml` 每晚也对 `@latest` 跑） |
| `deploy/worker-runtime/entrypoint.sh` | 同上 CLI flags；每次启动在 `/tmp/pi-agent` 重建 pi 的配置目录（`settings.json` 由镜像的 `pi-settings.json` 加上 `models.json` 里各模型的压缩线写成，见下一行；`models.json` 软链到只读挂载），平台扩展在每次 `session_shutdown` 把它恢复原样（`src/pi-agent-dir.ts`，2.6）；额外假设 pi 在 RPC 模式下把事件写到 stdout、别的诊断信息不混进同一个流（否则 `container-io.ts` 的 JSONL 逐行解析会读到非 JSON 行） | flag 改名同上；stdout 混入非 JSONL 内容会让 `agent-host` 的行解析静默丢弃（`JSON.parse` 失败即 `return`，不报错） | **人工**：同上；`runtime-whitelist.test.ts` 真实跑这个脚本（`NEXTTIME_RUNTIME_ROOT` 测试前缀，入口 / Worker 模式设了它就拒绝启动），覆盖 flag、配置目录重建与换会话时的恢复：已知资源类型与开关由种资源的用例兜住，新类型靠文件访问用例与第 4 节第 5 步，核对后在测试里种一份；`scripts/*.sh` 的 shell 语法/权限由 `pnpm ci:guards` 校验 |
| `packages/platform-extension/src/pi-settings.ts`（遗留 1193） | pi 的设置 `compaction.modelOverrides["<provider>/<model>"]` = `{reserveTokens}`：对话长过 `contextWindow − reserveTokens` 就压缩，没写在这里的字段用 `compaction` 下的；值不合法时 pi 拒绝启动；事件 `session_compact`（`reason`、`compactionEntry.tokensBefore`）与 `session_compact_failed`；压缩那次调用的输出上限（1.4.0 起是模型的 `maxTokens`，没写时 16,384；Worker 估算花费时按它，`modes/budget.ts` 的 `compactionEstimate`） | 改名或改含义，长上下文模型回到按「窗口 − 16K」压缩，短上下文模型压缩得太晚、对话超长被拒 | `compaction-line.sdk.test.ts`（真实 pi，几种窗口各在哪里压缩，32K 窗口压缩后能继续）、`pi-settings.test.ts`、`runtime-whitelist.test.ts` |
| `packages/platform-extension/src/compaction-fit.ts`（遗留 1207、1213、1214） | 压缩前截短放不下的旧内容，并决定压缩后原样保留哪些。镜像的 `pi-settings*.json` 写 `compaction.keepRecentTokens: 1`，pi 于是只留最后一条能作开头的消息，总有内容可压缩，扩展再往回加。用到的不是 pi 文档写明的用法：`session_before_compact` 的 `preparation` 可以原地改（`messagesToSummarize`、`turnPrefixMessages`、`isSplitTurn`、`firstKeptEntryId`），几个扩展处理函数按注册顺序看到同一个对象；`reason === 'overflow'`；`tokensBefore` 是供应商最近一次计数加之后几条的估算，刚被拒绝过时全是估算（字符数除以四）；`sessionManager.buildSessionProjection()` 的 `entries`（摘要那条的 `sourceEntry.type` 是 `compaction`）、`messages`；`getActiveTools()`、`getAllTools()`、`getSystemPrompt()`；`session_compact_failed.errorMessage`（供应商的错误文字前面有「… failed: 」）；运行时导入 `convertToLlm`、`estimateTokens`、`serializeConversation`（工具结果在摘要里只取前 2,000 个字符，这个数没有导出，扩展照着写了一份；升级时核对 `compaction/utils.js` 的 `TOOL_RESULT_MAX_CHARS`）与 pi-ai 的 `isContextOverflow`（生产镜像里没有单独装 pi-ai，由 pi 的扩展加载器提供）；`session_before_compact` 返回 `{ cancel: true }` 后这一轮接着跑；`input` 在 pi 为新消息检查要不要压缩之前发 | 改成传副本或改字段名：截短不生效，长对话换到上下文更短的模型后每一轮都被拒，而且压缩后几乎什么都不留；`isContextOverflow` 不认某家的措辞：被拒之后不再截得更短 | `compaction-fit.test.ts`、`compaction-line.sdk.test.ts`（真实 pi：换到更短的模型、`models.json` 写得比真实大、中文长对话、刚返回的工具结果不进摘要）、`append-only.sdk.test.ts`（进摘要的内容里没有实时状态） |
| `packages/agent-host/src/bridge.ts` | 对照 pi 0.84.4 源码验证、0.87.1 用真实 RPC 进程复核过的 RPC 事件词表：`message_update`（`assistantMessageEvent.type==='text_delta'`）、`tool_execution_start`/`tool_execution_end`（`toolCallId`/`toolName`/`args`/`result`）、`message_end`（`message.role==='assistant'`，`content` 数组的 `text` 段）、`agent_settled`；RPC 命令 `{"type":"prompt","id":<turnId>,"message":...}` 及响应 `{"type":"response","command":"prompt","id":...,"success":bool,"error"?}`；`{"type":"abort"}` | pi 改事件名/字段——`translatePiEvent` 把无法识别的类型**静默**降级为 `{kind:'none'}`（不抛错），后果是对话在平台侧看起来"卡住不动"而不是报错，属于最隐蔽的一类耦合失效 | `bridge.test.ts`（针对字面量 JSON fixture 的单元测试，fixture 是手写的、按 pi 0.84.4 文档/源码构造的，**不是**跑真实 pi 进程产出的——升级时这些 fixture 本身也需要对照新版本复核，见下节步骤 4；0.87.1 已对照真实 `pi --mode rpc` 捕获复核，见 2.1；0.99.2 同样复核，见 2.4；1.1.0 在开发机与镜像内复核，见 2.5；1.11.0 在开发机复核，见 2.7） |
| `packages/agent-host/src/bridge.ts` 的 `modelRefusalOf`（遗留 168、1066） | pi-ai 把一次出错的模型调用记成 `message_end` 里 `stopReason: 'error'` 的助手消息，原因写在 `errorMessage`，三种 api 各一种文字形状（1.1.0、1.11.0 实测）：anthropic-messages `<状态码> <正文>`（无正文时 `<状态码> status code (no body)`）、openai-completions `<状态码>: <正文>`、openai-responses `<provider> API error (<状态码>): <正文>`；连接失败三者都是 `Connection error.`。`modelRefusalOf` 从这里读出状态码，分成未绑定 / 被拒 / 限流 / 上游出错，不带原文 | pi-ai 改了任一形状，被拒和限流会被读成上游出错，或认不出 llm-proxy 的 401 `unbound_source`：对话里说错原因（Turn 仍记 `failed`） | `model-refusal.sdk.test.ts`（遗留 900）：本地起一个按 llm-proxy 回错的假服务（401 两种、403、402、413、429 有无正文、500、502、503、断连），锁定版本的真实 pi-ai 三种 api 各调一遍，把 pi-ai 写出的消息交给 `modelRefusalOf`。它用 `packages/agent-host` 的 devDependency `@earendil-works/pi-ai`，版本由 `check-pi-version-consistency.sh` 校验（第 3 节） |
| `packages/agent-host/src/host.ts` | 同一份 prompt/response 关联契约（`record.type==='response' && record.command==='prompt' && record.id===turn.turnId`）；`extension_error` 事件形状（`extensionPath`/`event`/`error`） | 同上，关联失败会导致 `turnAccepted`/`turnRejected` 永远等不到，Turn 挂起直到超时 | `host.test.ts`（同样基于手写 fixture，非真实 pi 进程） |
| `packages/agent-host/src/container-io.ts` | 假设 pi 的 RPC stdout 是严格 JSONL：LF 分隔、每行一个 JSON 对象、不会因为遇到 U+2028/U+2029 而拆行（`docs/rpc.md` framing 契约，本模块特意不用 `node:readline` 就是因为它不满足这条） | pi 若改变 framing（比如 stdout 混入非 JSONL 诊断行），手写的 buffer+`indexOf('\n')` 分帧逻辑可能拆出坏行，静默被 `JSON.parse` 失败吞掉 | 无专门针对 pi framing 变化的测试；仅有通用的分行单元覆盖 |
| `packages/worker-supervisor/src/{spawn-spec,task-spawn-spec}.ts` | 入口/Worker 容器 env 契约：`KERNEL_URL`/`KERNEL_LLM_URL`/`CAPABILITY_HANDLE`（固定标记 `source-bound`，Handle 按容器地址绑定）/`WORKSPACE_ID`/`NEXTTIME_MODE`/`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`（+小写镜像）；常驻模式额外要 `HOME`；目标评审 Task 和目标规划 Task 额外带 `NEXTTIME_BUILTIN_TOOLS=read_only`（2.2）；挂载 `/workspace`（读写）、平台目录 `/opt/nexttime/platform`（只读：系统提示与已发布 Skill）、`/opt/nexttime/models.json`（只读）；`PI_CODING_AGENT_DIR` 不由 spawn spec 给，由 `entrypoint.sh` 指向 `/tmp/pi-agent`（2.6）；这套布局与镜像 label `ai.nexttime.runtime-contract` 绑定（`runtime-contract.ts`） | pi 改 env var 名字（比如 `PI_CODING_AGENT_DIR`）或 `getAgentDir()`/`getModelsPath()` 解析逻辑，会让容器读不到 `models.json`，模型路由整体失效 | `spawn-spec.test.ts`/`task-spawn-spec.test.ts`（纯 builder 单元测试，断言 env 与挂载，不跑真实 pi 进程）；`resident-service.test.ts`/`task-service.test.ts`（契约 label 不符时拒绝）；`runtime-whitelist.test.ts`（真实 pi 从软链的 `models.json` 选中模型） |
| `packages/llm-proxy/src/gen-models-json.ts` | 生成 pi 的 `models.json`，对照 pi 0.84.4（0.87.1、0.99.2、1.1.0、1.11.0 复核未变）的 `ModelsConfigSchema`/`ProviderConfigSchema`：`{providers:{<id>:{baseUrl,apiKey,api,models:[{id,cost?,contextWindow,maxTokens,compactAtTokens}]}}}`（`compactAtTokens` 是平台自己的字段，pi 忽略不认识的键）；`api` 取值 `openai-completions`/`openai-responses`/`anthropic-messages`；`apiKey` 的 `$VAR`/`${VAR}` 模板由 pi 自己的 `resolveConfigValue` 在容器内解析 | pi 改这个 schema（新增必填字段、改 `api` 枚举值、去掉 `$VAR` 模板支持）会让每个 agent 容器拿到内核，但模型请求全部失败 | `gen-models-json.test.ts`（对照固定 fixture 的 schema 形状单元测试，不跑真实 pi 解析 `models.json`） |
| `packages/shared/src/skill.ts` | Skill 名称/描述校验规则镜像自 pi 0.84.4（0.87.1、0.99.2、1.1.0、1.11.0 复核未变）`core/skills.ts` 的 `validateName`/`validateDescription`（1–64 位小写字母数字+单连字符；描述 ≤1024 字符） | pi 改校验规则，本仓库这边校验通过的 Skill 挂载到真实 pi 容器时可能被拒绝（或反过来，pi 放宽了但这边仍然拒绝合法输入） | `skill.test.ts`（镜像规则的单元测试，不对照 pi 自己的校验器跑） |
| `deploy/accept/driver.mjs` `transcript-stats`（0.87.1 核对时补入本表） | 直接读 Worker 的 pi 会话 JSONL：`type:"message"` 条目，`message.role` 为 `assistant`（`content[]` 里的 `toolCall` 块、`model`）或 `toolResult`（`toolCallId`/`isError`） | pi 改会话条目格式，验收脚本的 `TOOL_*`/`MODEL` 统计会静默归零（验收误判，不影响运行时） | 无自动测试；升级时拿同一轮真实运行的两版会话文件各跑一次对比 |
| `packages/llm-proxy/src/outbound-policy.ts`（1.1.0 核对时补入本表） | `FORWARDED_ANTHROPIC_BETAS` = pi-ai `api/anthropic-messages.js` `getBetaFeatures` 可能发的值；`stripProviderServerTools` 认识的 pi 工具声明位置：顶层 `tools`、OpenAI 两种 api 消息 / input 项里的 `tools`、Anthropic 消息里 `tool_addition` 的 `tool_definition` | pi 新增一个 beta 值 → 该值被丢弃并记日志，用到它的请求在供应商侧失败；pi 新增一个工具声明位置而过滤器不认识 → 服务端工具绕过 R-30 / D-29 的剥离 | `outbound-policy.test.ts`（含真实 pi 1.1 请求形状的用例）；**人工**：升级时 diff `getBetaFeatures` 与各 api 的工具转换（2.5 的做法） |
| 文档中写明当前 pi 版本的位置 | `docs/development-tasks.md` §0.3 与风险表、`docs/runbooks/host-agent-host.md`、`docs/runbooks/host-worker-runtime.md`、`docs/graph-ai-middle-platform-design.md`、本手册第 1 节；`deploy/worker-runtime/{Dockerfile,entrypoint.sh}` 与 `bridge.ts` 的头部核对注释（`README.md` 已不写具体版本；`docs/design-review-2026-09-01.md`、`docs/reference-projects-and-oss-landscape.md`、各任务"实现说明"里的 0.84.4 是历史记录，不改） | 纯文档漂移，不影响运行时，但升级后不改会误导下一个读者 | 无自动校验；升级步骤里作为一步手工 `grep` |

### 2.1 0.84.4 → 0.87.1 核对结果（2026-09-26）

核对方法：把 0.84.4 与 0.87.1 两个 npm 包装进仓库外的临时目录，逐文件 diff 对应的 `dist/*.js`/
`*.d.ts`/`docs/`，并跑 `pi --help`、`pi --version`；另外用 `deploy/fake-llm` 做上游、按 entrypoint.sh
的 flag 真实启动两个版本的 `pi --mode rpc`（不带扩展、带 `-e` 真实平台扩展 entry 模式、worker 模式各
一轮），把捕获的 stdout 喂给 `bridge.ts` 的 `translatePiEvent` 对比。结论取值：**未变**（行为与
本仓库依赖的形状一致）/ **已适配**（本 PR 有改动）/ **需主机验收**（本机无 Docker，镜像内行为只能
在主机上确认）。

| 行 | 结论 | 证据 |
|---|---|---|
| `platform-extension/package.json` | 已适配 | 两个字段改为 `0.87.1`；`check-pi-version-consistency.sh` 通过 |
| `index.ts` 默认导出 | 未变 | `loader.js` 仍是 `jiti.import(path, {default: true})` + `typeof === 'function'`；SDK 测试与真实 CLI `-e` 均加载成功 |
| `modes/{entry,worker}.ts` | 未变 | 用到的六个事件仍在 `ExtensionEvent`；`pi.on()` 改为返回退订函数（兼容）；0.87 `context` 处理器不再看到 system 消息——本仓库只在末尾追加 `custom` 消息，不受影响（真实 CLI 跑完 session 文件里无 `nexttime-*-context`）；0.87 `agent_settled` 中请求的新 run 延后执行——本仓库不在该钩子里发 prompt；`terminate` 仍由 `agent-loop.js` 处理；0.86 `details` 限定 JSON 兼容值——`typecheck` 通过 |
| `tool-schema.ts` | 未变（新增校验已满足） | 0.86 注册时要求 object 形状 `parameters`，本仓库两个转换函数恒产出 object；strict-prefer 采样只作用于内置工具；0.87 对未声明支持的 OpenAI 兼容端点不再发 strict schema（对 llm-proxy 是放宽） |
| `{entry,worker,interactive}.sdk.test.ts` | 未变 | 所有具名导出仍在；`pnpm --filter @nexttime/platform-extension test` 102/102 通过（与 `pi-drift.yml` 09-24/25/26 对 `@latest`=0.87.1 的结果一致） |
| `bindExtensions` 的坑 | 未变 | `bindExtensions` 仍在内部 `emit(session_start)`，`rpc-mode.js` 仍调用它；真实 CLI worker 模式自驱动一轮后 `exit 0` |
| `Dockerfile` | 未变；需主机验收 | `pi --help` 两版 diff 只多一行 `META_API_KEY`；`resolvePromptInput`、`config.js` 的 agent-dir/`models.json` 解析、`containerization.md` 配方逐字相同；0.86 去掉了原生 clipboard 依赖，无 install script；`PI_OFFLINE` 仍关掉版本检查与 RPC 模式的目录刷新。默认激活工具集表述已更正（见上表） |
| `entrypoint.sh` | 未变；需主机验收 | flag 同上；0.87.1 对缺失/非法 `--mode` 报错退出（`rpc` 合法）；0.87.1 `docs/rpc.md` 明文"stdout 只放协议记录，诊断走 stderr"，真实运行 stdout 0 行非 JSON、扩展的 `console.*` 输出都在 stderr |
| `bridge.ts` | 未变（新记录已覆盖、fixture 已补） | 真实 RPC 流对比：0.87.1 唯一新增是首轮开头一对 `message_start`/`message_end`（`message.role === 'system'`，0.86 起系统提示进 transcript），非 assistant 角色，本来就被丢弃；两版经 `translatePiEvent` 输出逐行相同；RPC 流上的 `turn_end` 仍是 `{message, toolResults}`（0.87 扩展的是扩展钩子的 `TurnEndEvent`，不是这条流）；`bridge.test.ts` 加了 system 消息用例 |
| `host.ts` | 未变 | `rpc-mode.js` 只改了 steer/follow_up 的 `source` 标记；`prompt`/`switch_session`/`abort` 响应与 `extension_error` 形状不变，真实运行三种响应都回显 `id` |
| `container-io.ts` | 未变 | `dist/modes/rpc/jsonl.js` 逐字相同 |
| `worker-supervisor` spawn spec | 未变 | `PI_CODING_AGENT_DIR`、`getAgentDir`/`getModelsPath`、`<agentDir>/skills` 不变 |
| `gen-models-json.ts` | 未变 | 本仓库写出的字段不变，`$VAR` 解析文件逐字相同；新增字段均为可选（`inputLimits`/`promptCache`/新 `compat` 键）；不写 `promptCache` 让 0.86 的 prompt 缓存保温（默认 `streaming`）对平台模型保持不触发；真实运行不传 `--model` 时 pi 从 `models.json` 选中了模型 |
| `skill.ts` | 未变 | `validateName`/`validateDescription` 与 64/1024 上限逐字相同 |
| `driver.mjs` `transcript-stats` | 未变 | 同一轮真实运行的 0.84.4/0.87.1 会话文件输出逐字相同；0.87.1 多出的 `role: system` 消息条目被跳过 |
| 文档 | 已适配 | 见上表最后一行 |

0.85–0.87 里本仓库不依赖、但值得知道的变化：pi 会话 JSONL 里多了一条 `role: system` 的消息条目
（内核只把 `sessionJsonlPath` 记成 Source URI，不解析内容）；新增的 `/bug` 上报与崩溃日志只在交互
模式生效（容器用的是 RPC 模式），遥测/provider attribution 代码与 0.84.4 逐字相同；未传 `--model`
时的初始模型选择逻辑（`findInitialModel`）逐字相同，只是"已知 provider 的首选默认模型"表改了
`radius`/`xai` 两项、加了 `meta`——只有平台 provider 恰好叫这几个名字且同时列出新旧默认 id 时，
初始模型才会变。

### 2.2 内置工具全开（2026-09-27，STATUS 遗留 95）

维护者决定："pi agent 本身的权限其实不需要限制的，主要限制是访问其他系统"。落地在
镜像自带的 pi 全局设置 `deploy/worker-runtime/pi-settings.json`：`defaultTools` =
`read,bash,edit,write,grep,find,ls`，`entrypoint.sh` 每次启动用它写出 `<agentDir>/settings.json`（遗留 1193 起另加各模型的
压缩线，别的原样；入口与 Worker 都是 `/tmp/pi-agent`，2.6；2026-10-23 之前是合并写入 `/workspace/.pi/agent/settings.json`，日志行
`check=pi_default_tools`），日志行 `nexttime-selfcheck check=pi_resource_discovery result=off`。

例外（S11 GO18a 遗留，独立复核 N6；遗留 697）：目标评审员和目标规划器读的是别人的 Worker 写的东西（步骤输出、先例），
不该执行其中任何一样。内核给评审 Task 和规划 Task 的 spawn 都带 `builtinTools: read_only`
（`application/task/spawn.ts`，按 Task 的 `purpose`（`review`、`planning`）定，不看定义），
worker-supervisor 给容器设 `NEXTTIME_BUILTIN_TOOLS=read_only` 与 label `nexttime.builtin-tools=read_only`，
`entrypoint.sh` 改用镜像里的 `pi-settings-read-only.json`（`defaultTools` = `read,grep,find,ls`，没有
bash / edit / write），日志行 `nexttime-selfcheck check=builtin_tools result=ok set=read_only`；平台扩展换会话时
恢复的也是这一份（`NEXTTIME_PI_SETTINGS`）。别的取值直接退出（`check=builtin_tools result=fail
reason=unknown_value`）。镜像因此是运行时契约 3（2.6），旧镜像会忽略这个变量，worker-supervisor 不用它起容器。
这种 Worker 的 grep / find 不按忽略规则、也不因文件里有 NUL 字节而略过文件（遗留 1160）：`PATH` 最前面是镜像里的
`/opt/nexttime/read-only-bin`，里面是带 `--no-ignore --binary --no-mmap` 的 `rg` 和带 `--no-ignore` 的 `fd`（不用 `--text`：没有换行的大文件会整个进
内存）。pi 的工具说明仍写着 Respects .gitignore，对这种 Worker 不适用。这不是完整性保证：个别文件 grep 仍可能没有
命中，find 都列得出。普通 Worker 搜的是自己的工作目录，保持 pi 的默认。升级 pi 时由构建时的
`selfcheck-search-tools.mjs` 核对，不符就构建失败；它也核对带上下文行的 grep 对这类文件照常显示（2.7）。

| 事实（0.87.1 已安装包） | 位置 |
|---|---|
| 内置工具全集 read/bash/powershell/edit/write/grep/find/ls；默认只激活 read/bash/edit/write | `dist/core/tools/index.js` `allToolNames`；`dist/core/sdk.js:140` `defaultActiveToolNames` |
| 设置里的 `defaultTools` 替换默认激活清单，不形成允许清单 | `dist/core/sdk.js:141-145`；`dist/core/settings-manager.js` `getDefaultTools()` |
| **`--tools` 是覆盖所有工具的允许清单**，扩展注册的工具不在清单里就被过滤掉——用它会关掉平台扩展的内核工具 | `dist/core/agent-session.js:2496-2504`（`isAllowedTool` 同时过滤 `getAllRegisteredTools()`） |
| 无允许清单时扩展工具全部激活 | `dist/core/agent-session.js:176-177`（`includeAllExtensionTools: true`） |

`find` 与 `grep` 各要一个镜像里的二进制（STATUS 遗留 698）：pi 先找自己 agent 目录下的副本，再找 PATH 上的
`fd` / `fdfind`（find）与 `rg`（grep），都没有才去 GitHub 下载，而镜像设了 `PI_OFFLINE=1`，下载被关掉。遗留 698
之前镜像没有 fd，每次 `find` 都报 `fd is not available and could not be downloaded`。

- `rg`：apt 的 `ripgrep`（bookworm 13.0.0），pi 用到的参数它都支持。
- `fd`：**不用** apt 的 `fd-find`。bookworm 是 fd 8.6.0，而 pi 在 git 仓库之外会加 `--no-require-git`（fd 8.7.0
  才有），8.6 直接报参数错误，大多数 Worker 工作目录不是仓库，`find` 照样失败。镜像改装 fd 官方发布的静态
  （musl）构建，版本和 amd64 / arm64 两个包的 SHA-256 写在 Dockerfile 里，装到 `/usr/local/bin/fd`，两份许可证
  （MIT / Apache 2.0）放在 `/usr/local/share/doc/fd/`。升级 fd 要同时改版本和两个摘要；从源码构建镜像因此也要
  能访问 GitHub 的 release 下载。这个钉子没有 bot 盯（Dependabot 只管 npm 安全告警，`image-pins` 只管镜像
  digest），每个依赖波次手动核对一次 fd 的新版本与安全公告。

Dockerfile 在 `ENV PI_OFFLINE=1` 之后跑 `selfcheck-search-tools.mjs`：以镜像用户、镜像环境、空的 agent 目录，
用装进去的 pi 真跑一次 `find` 和 `grep`，跑不通就构建失败。升级 pi 时，如果它改了要找的命令名、换了二进制，
或者开始传装着的版本不认识的参数，这一步会先失败。第一版就是这样发现 bookworm 的 fd 8.6 不够用的。

`powershell` 不开：镜像里没有 pwsh，开了只会多一个用不了的工具。升级 pi 时核对上表各行仍成立
（尤其 `defaultTools` 的键名与"`--tools` 过滤扩展工具"；上表行号是 0.87.1 的，0.99.2 的复核与新位置见
2.4）。主机核对：入口容器日志有
`check=pi_resource_discovery result=off`；真跑一轮后，会话 JSONL 的 system 消息 `toolsAdded` 同时含
这 7 个内置工具与平台扩展工具（`find_operations`、`request_action` 等）。

### 2.3 入口逐轮工具投射（2026-09-27，收尾波次 C3，原 P4）

**做什么**：入口 agent 的门工具（`<gate>.<op>` → `observe_operation`）过去只在 `session_start` 读一次
`list_allowed_operations`，之后在工作区启用的门、发布 / 弃用的 Operation 要等容器重建才进入 / 退出
智能体的工具列表。现在每轮开始（pi 的 `before_agent_start`，每条用户消息一次）再读一次同一个读模型
（`modes/gate-tool-projection.ts`，入口模式调用），新出现的注册并激活、不再列出的停用，下一条消息即
生效、不重启容器。**投射只是展示，不是授权**：内核对每次调用照常执行 `observeRefusal` 等检查，
工具列表过期只会得到一次被拒的调用，内核侧一处未放宽。

| 事实（0.87.1 已安装包） | 位置 | 本仓库怎么用 |
|---|---|---|
| `on(event: "before_agent_start", handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>)`；处理器被逐个 `await`，在 `input` 之后、构建本次运行的第一个请求之前 | `dist/core/extensions/types.d.ts:555,997`；`dist/core/extensions/runner.js` `emitBeforeAgentStart`；`dist/core/agent-session.js:1230,1283` | 刷新点；`input` 先跑，所以日志里的 `turn_id` 是本轮的 |
| `registerTool(tool)` 在 bind 之后也可调：按名字存入（同名覆盖定义）后 `refreshTools()`；对注册表是新名字的自动激活，原来激活的保持激活 | `dist/core/extensions/loader.js:220-230`；`agent-session.js` `_refreshToolRegistry` | 新允许的 Operation 在刷新时注册；定义变了（描述 / schema / blast radius）同名重注册 |
| 没有 `unregisterTool`；`setActiveTools(toolNames: string[]): void` **整体替换**激活集（含内置工具），未知名字忽略；`getActiveTools(): string[]`、`getAllTools(): ToolInfo[]` | `types.d.ts:1070-1074`；`agent-session.js` `setActiveToolsByName` | 下一集 = 当前激活集去掉"本投射分配过、这次不再列出"的名字 + 追加新名字；只动自己分配的名字，内置工具与 17 个静态能力工具原样保留、顺序不变 |
| 处理器调了 `setActiveTools()` 且没改 `event.systemPromptOptions.selectedTools` 时，本次运行用实时装载（工具声明 + 系统提示分节据此重建）；同一运行里后续每个请求也读实时装载 | `agent-session.js:1282-1290`、`_installAgentNextTurnRefresh`（`selectedTools: this.getActiveToolNames()`） | 本扩展只调 `setActiveTools`、不改 `selectedTools`，返回 `undefined`（不覆盖系统提示、不注入消息） |
| 工具集随 transcript 走：变化记成一条 `role: system` 消息的 `toolsAdded` / `toolsRemoved`；系统提示的工具段只列带 `promptSnippet` 的工具 | pi-ai `dist/types.d.ts` `SystemMessage`、`dist/utils/transcript.d.ts` `getCurrentTools`；`dist/core/system-prompt.js` `buildSystemPromptSections` | 门工具不带 `promptSnippet`，模型经工具声明看到它们；主机上看会话 JSONL 的这条 system 消息即可核对 |

**行为约定**：

- 每轮至多一次内核读：`session_start` 一次 + 每条用户消息一次；同一轮里的多次 LLM 请求、排队的
  follow-up / steer 不再读（它们没有新的 `before_agent_start`，沿用本轮开始时的工具集）。
- 读取超时 2 s（`GATE_TOOL_REFRESH_TIMEOUT_MS`）；超时 / 内核报错 / 响应里没有 `items` 数组 →
  保留上一轮的工具集并记一条警告，不阻塞这一轮、不会因瞬时错误掉到零个门工具。`{items: []}` 才是
  "什么都不允许"。
- 名字在一个会话内稳定：同一 `(gatekeeperId, operation)` 始终是同一个工具名，一个名字不会改指另一
  个 Operation；会撞上别人已注册名字（内置、静态能力工具，例如门 `get` 的 `object` → `get_object`）
  的 Operation 改用 `gateToolName` 的 `gatekeeperId` 兜底名，兜底名也被占用时再加编号（`_2`、`_3`…，
  规则在 `@nexttime/shared` 的 `allocateGateToolName`，内核 MCP 投影同用这一条），不会覆盖或停用别人
  的工具。Worker 与 interactive 模式在 `session_start` 一次性注册门工具，同样先保留已注册的名字。
- 哪些变更**不重启**就在下一条消息生效：在工作区启用门实例（`enable_gate_instance`）、发布 / 弃用
  观察类 Operation（含智能体 `propose_operation` 经审阅后发布的）——它们不轮换 Handle。哪些变更
  **仍会重建容器**：授权、
  「我的智能体」排除（AgentProfile）、AgentPolicy、连接器禁用清单 / 模式、成员角色——它们吊销入口
  Handle，下一轮 agent-host 拿到新 Handle，worker-supervisor 按 jti 不同重建容器（`resident-service.ts`）；
  这是授权交付（Handle 经环境变量在容器启动时注入），不是投射，本项未改。要让这些也免重启，需要
  Handle 可热更新（`productization-plan-v2` §7 已记"另立项"）。

**日志**（入口容器 stderr，`docker logs` 可见；一行一条，`key=value`）：

```text
nexttime-entry check=tool_projection result=changed trigger=turn turn_id=<turnId> added=<名字,…|-> removed=<名字,…|-> redefined=<名字,…|-> gate_tools=<N>
nexttime-entry check=tool_projection result=kept_previous trigger=turn turn_id=<turnId> reason=<timeout|network|capability_error|invalid_response> [code=<code>] message="…"
```

没有变化的轮次不打日志；`trigger=session_start` 那条是容器启动时的首次投射。

**主机核对**（不改主机上项目目录之外的任何东西；结果记 `docs/private/`）。在一个验收用工作区里做
（S4 探针同款的临时工作区即可）——第 3 步的弃用不可逆（Operation 只有 `draft → published`，弃用后
不能再发布），**不要在日常使用的工作区里弃用真实 Operation**：

1. 在该工作区用一个成员发第一条消息拉起入口容器，记下身份：
   `docker inspect -f '{{.Id}} {{.State.StartedAt}}' nexttime-entry-<principalId>`。
2. **出现**：owner 在控制台给该工作区启用一个它尚未启用的门实例（`enable_gate_instance`，会连带
   发布该门的 Operation），然后在对话里发一条消息（可以直接问"你现在能读哪些系统"）。期望：
   `docker logs nexttime-entry-<principalId> 2>&1 | grep 'check=tool_projection' | tail -3` 有一条
   `result=changed trigger=turn turn_id=<这一轮> added=<gate>_<op>…`；第 1 步的 Id 与 StartedAt 不变
   （没有重建）；会话 JSONL（容器内 `/workspace/.pi/sessions/`）最新一条带 `toolsAdded` 的 `role: system`
   消息含这些名字；agent 能真的调用其中一个（审计有一条 `observe_operation`）。
3. **消失**：在该工作区的能力目录弃用刚才那个门的一个观察类 Operation，再发一条消息。期望：日志
   `removed=<gate>_<op>`、`toolsRemoved` 含该名字、容器仍未重建；agent 若按旧记忆去调，得到的是
   pi 的 `Tool <name> not found` 错误结果（`pi-agent-core` `agent-loop.js`），不是一次成功调用。
4. **对照**（预期仍重建）：在「我的智能体」勾掉一个门再发消息——容器 StartedAt 变化（supervisor
   `restarts` +1），新容器 `trigger=session_start` 那条日志的工具集已不含该门。这是 Handle 轮换的既有
   行为，不是回归。

**升级 pi 时核对**：上表五行逐条仍成立（尤其 `before_agent_start` 的"实时装载优先"判定、`registerTool`
在 bind 后可用且新名字自动激活、`setActiveTools` 整体替换语义）；`entry.sdk.test.ts` 的
"per-turn projection" 用例用真实 SDK 从每个请求的 transcript 回放出模型实际看到的工具，是这几条
的自动探针（`pi-drift.yml` 每晚也跑它）。上表行号是 0.87.1 的；0.99.2 逐条复核与新位置见 2.4。

### 2.4 0.87.1 → 0.99.2 核对结果（2026-10-01）

npm 上 0.87.1 之后直接是 0.99.0 / 0.99.1 / 0.99.2（没有 0.88–0.98），变更以 0.99.2 包自带的
`CHANGELOG.md` 为准。核对方法：把两版 `pi-coding-agent`/`pi-ai`/`pi-agent-core`（0.99.2 另有新依赖
`pi-mcp`/`pi-codemode`）装进仓库外的临时目录，逐文件 diff `dist/*.js`/`*.d.ts`/`docs/`，跑两版
`pi --help`、`pi --version`；按 Dockerfile 的方式（`npm install --ignore-scripts`）装两版 CLI，用
`deploy/fake-llm` 做上游、`packages/platform-extension/src/test-support/fake-kernel.ts` 做内核，按
entrypoint.sh 的 flag 与环境（`--mode rpc --session-dir -e --system-prompt <文件>`、`PI_OFFLINE=1`、
`PI_CODING_AGENT_DIR`、`settings.json` 写七个 `defaultTools`、与 `gen-models-json.ts` 同形的
`models.json`）真实启动 `pi --mode rpc` 三种运行：不带扩展；带真实平台扩展 entry 模式（普通一轮、
调用一次逐轮投射出的门工具 `accept_s2_api_stock_get`、`switch_session` 后再一轮、`abort`）；worker
模式（自驱动一轮后退出）。stdout 喂给 `translatePiEvent` 对比，会话文件喂给 `driver.mjs
transcript-stats` 对比。注意：这些真实进程跑在 Windows 开发机的 node 22.19 上，不是镜像里的
Linux + node 24；镜像内行为仍需主机验收。结论取值同 2.1，另加 **测试已适配**（只改测试代码）。

| 行 | 结论 | 证据 |
|---|---|---|
| `platform-extension/package.json` | 已适配 | 两个字段改为 `0.99.2`，`pnpm-lock.yaml` 随 `pnpm install` 更新；`check-pi-version-consistency.sh` 通过。新依赖 `pi-mcp`/`pi-codemode`（含 `quickjs-wasi` 的 wasm）在 `npm install --ignore-scripts` 下没有 install script |
| `index.ts` 默认导出 | 未变 | `core/extensions/loader.js` 的加载与默认导出约定未改（diff 只多了 `registerMcpServer`/`registerVirtualModel`/`getSettings` 与 `registerCommand` 参数校验）；SDK 测试与真实 CLI `-e` 均加载成功 |
| `modes/{entry,worker}.ts` | 未变；测试已适配 | 用到的事件名仍在 `ExtensionEvent`；工具 `execute()` 的 `ctx` 参数类型改为 `ExtensionContext` 的子类型 `ExtensionToolContext`（多 `tools`/`executeTool()`，`core/extensions/types.d.ts:269,492`）——生产代码不受影响，但 `modes/{entry,worker,interactive}.test.ts` 的 `fakeCtx()` 声明为 `ExtensionContext` 再传给 `execute()`，`tsc` 报 34 个 TS2345；本次只把三个桩的类型标注改成 `ExtensionToolContext`。`pi-agent-core` `agent-loop.js:579` 起把 `execute()` 返回值上的顶层 `isError: true` 也当失败——本仓库失败一律 throw、从不在返回值上设 `isError`，不受影响；`terminate`、`context` 消息不落盘（真实运行会话文件无 `nexttime-*-context`）均未变 |
| `tool-schema.ts` | 未变 | 注册时 object 形状 `parameters` 校验未变（`loader.js:233-235`）；新增的 `exposure`（默认 `direct`）、`defaultActive`、`outputSchema` 均可选，本仓库不设 |
| `{entry,worker,interactive}.sdk.test.ts` | 未变 | 具名导出仍在；`pnpm --filter @nexttime/platform-extension test` 117/117（与 `pi-drift.yml` 09-29/30、10-01 对 `@latest` 的结果一致）。**此前 `pi-drift.yml` 只跑 vitest、不跑 `tsc`**，上一行的类型破坏它连续三晚都没看见——本次升级 PR 已给它补上 `typecheck`（§6）；升级本身仍以本地 `pnpm -r typecheck` 为准 |
| `bindExtensions` 的坑 | 未变 | `modes/rpc/rpc-mode.js:230` 仍调 `bindExtensions`，`core/agent-session.js:2536` 起仍在内部 `emit(session_start)`；真实 CLI worker 模式两版都自驱动一轮、`report_task_result` 后 `exit 0` |
| `Dockerfile` | 未变；需主机验收 | `pi --help` 两版 diff 只有新增的 `pi mcp` 子命令与 `-e`/`-ne` 的说明（`-e` 可加载 `builtin:<name>`；`-ne` 也关内置扩展）；`--mode`/`--session-dir`/`-e`/`--system-prompt` 不变（`dist/cli/args.js`）；`resolvePromptInput` 逐字相同（真实运行 system 消息里有提示文件内容）；`config.js` 的 agent-dir / `PI_CODING_AGENT_DIR` / `models.json` 解析未变（diff 只加了 codemode 的 QuickJS/worker 路径）；`docs/containerization.md` 逐字相同；`engines.node` 仍 `>=22.19.0`；`PI_OFFLINE` 仍关掉版本检查（`utils/version-check.js:37`）与 RPC 模式目录刷新（`main.js:758`）；默认激活四件套搬到 `core/settings-manager.js:35` `DEFAULT_TOOL_NAMES`，值不变 |
| `entrypoint.sh` | 未变；需主机验收 | flag 同上；真实运行两版 stdout 都是 0 行非 JSON，扩展日志都在 stderr；`defaultTools` 纯名字列表仍整体替换默认集（`settings-manager.js:55` `resolveDefaultTools`；0.99 新增的 `+name`/`-name` 修饰语法本仓库不用）；真实运行首条 system 消息 `toolsAdded` 两版逐项相同：7 个内置 + 17 个静态能力工具 + 投射出的门工具，没有 `codemode`/`tool_search` |
| `bridge.ts` | 未变 | 真实 RPC 流对比：三种运行的事件类型序列逐条相同，`translatePiEvent` 输出逐条相同，`tool_execution_start`/`_end` 字段集合不变。唯一差异是 prompt 成功响应多了 `data: {disposition: "started"|"queued"|"handled"}`（`rpc-mode.js:298` 起的 `case "prompt"`，0.99.0 "per-input disposition"）——`bridge.ts` 不读响应 |
| `host.ts` | 未变 | 关联条件（`type`/`command`/`id`/`success`）不变，多出的 `data` 被忽略，三种响应仍回显 `id`；`switch_session`/`abort` 响应与 `extension_error` 形状不变（`rpc-mode.js` diff 只动了 prompt/steer/follow_up）。prompt 失败：0.87.1 先 `preflightResult(false)` 再由 `catch` 回错误响应，0.99.2 直接 throw 进同一个 `catch`，对外仍是 `success:false` + `error`。`disposition: "handled"`（扩展命令或 `input` 处理器吞掉了 prompt，不会有 `agent_settled`）本仓库遇不到：下发的 prompt 以 `<!--nexttime:turn_id=…-->` 开头而不是 `/`，入口扩展的 `input` 处理器只做 `transform` |
| `container-io.ts` | 未变 | `dist/modes/rpc/jsonl.js` 逐字相同 |
| `worker-supervisor` spawn spec | 未变 | `PI_CODING_AGENT_DIR`、`getAgentDir`/`getModelsPath`、`<agentDir>/skills` 不变；真实运行从 `PI_CODING_AGENT_DIR` 下的 `models.json` 选中了模型 |
| `gen-models-json.ts` | 未变 | `core/model-config.js`（`ModelsConfigSchema`）与 `resolve-config-value.js` 逐字相同；`provider-composer.js` 把 `models.json` 里的定义限定为 chat 模型（不写 `type` 即 chat，本仓库不写）；真实运行不传 `--model` 时选中 `platform/fake-echo`，`$CAPABILITY_HANDLE` 模板解析成功（否则 prompt 会因无 key 被拒） |
| `skill.ts` | 未变 | `core/skills.js` 逐字相同 |
| `driver.mjs` `transcript-stats` | 未变 | 同一轮真实运行（entry、worker）的两版会话文件输出逐字相同；条目序列相同，0.99.2 的 assistant 消息多一个 `thinkingLevel` 字段（不读）|
| 2.2 内置工具全开 | 未变 | 见 `entrypoint.sh` 行；`--tools` 仍是覆盖扩展工具的允许清单（`agent-session.js:2753-2761`）；无允许清单时扩展工具注册即激活，条件变为"exposure 是 `direct`/`model-only` 且 `defaultActive !== false`"（`:2814-2818`、`:2835`）——平台扩展工具两个字段都不设，默认 `direct`，行为不变 |
| 2.3 逐轮工具投射 | 未变 | `before_agent_start`（`types.d.ts:1164`；`runner.js:1115` `emitBeforeAgentStart`）；"处理器没改 `selectedTools` 就用实时装载"判定逐字相同（`agent-session.js:1528-1536`），同一运行后续请求仍读实时装载（`:516-528`）；`registerTool` 在 bind 后可调、新名字自动激活（`loader.js:231-241` → 无参 `_refreshToolRegistry()`，`:2820-2826`）；`setActiveTools` 仍整体替换、未知名字忽略，另外忽略 `hidden` 工具（`:1078` → `_applyToolLoadout`）；transcript 的 `toolsAdded`/`toolsRemoved` 不变（pi-ai `dist/types.d.ts:350`）；`Tool <name> not found`（pi-agent-core `agent-loop.js:486`）。内置 MCP 扩展也挂了 `before_agent_start`（`extensions/mcp/index.js:893`），只改 `systemPromptOptions.sections`、不改 `selectedTools`，不影响上面的判定。`entry.sdk.test.ts` per-turn projection 通过；真实 CLI 里门工具在 `session_start` 投射并被调用一次 |
| 文档 | 已适配 | 见 2 节表最后一行 |

0.88–0.99 里本仓库不依赖、但值得知道的变化：

- **内置扩展**：0.99.0 起 CLI 默认加载 `llama.cpp`（0.87.1 已有）、`codemode`、`tool-search`、`mcp`
  四个内置扩展（`dist/extensions/index.js`）。`codemode`/`tool_search` 两个工具 `defaultActive: false`
  （`extensions/codemode/index.js:26`、`extensions/tool-search/index.js:11`），不写进 `defaultTools`
  就不激活。MCP 扩展只读 `<agentDir>/mcp.json`（项目级 `.pi/mcp.json` 需项目受信任，
  `trust-manager.js` 已把它列入 `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES`）；容器里没有这个文件时 `session_start` 直接返回
  （`extensions/mcp/index.js:848`）——不连接、不激活 codemode、系统提示没有 `mcp_servers` 段。新增
  斜杠命令 `/mcp`（以前只有 `/llama`）；下发的 prompt 以 turn 标记开头，触发不到。
- **治理含义**（当时未改；2026-10-23 维护者决定白名单启动，已收紧，见 2.6）：智能体能写自己的 `/workspace/.pi/agent/mcp.json`，下次容器启动
  时 pi 会按它连 MCP 服务器（stdio 子进程或 HTTP）。这不是新能力——它本来就能往
  `<agentDir>/extensions/` 写扩展让 pi 自动加载，也能直接用 bash 起进程；出网仍只走 egress 代理，
  内核侧的门与审批不受影响。若要收紧，entrypoint 加 `-ne`（关掉扩展自动发现与内置扩展，`-e`
  显式加载的平台扩展照常）即可，但这与 2.2 "pi 自身权限不限制"的决定相反，需要另行决定。
- 会话文件改为首条 user 消息时就落盘（以前是首条 assistant 回复，`session-manager.js`
  `_hasConversation`）；assistant 消息多 `thinkingLevel`。内核只把 `sessionJsonlPath` 记成 Source URI。
- `-e` 加载的扩展若在自己 `package.json` 的 `dependencies` 里写了 `@earendil-works/pi-*`，0.99 会出一条
  "应改为 peerDependencies" 的警告（`resource-loader.js` `collectExtensionPackageWarnings`，只对带包
  元数据的扩展）；本机真实运行以文件路径 `-e` 加载平台扩展，stderr 没有这条。
- 未传 `--model` 时的初始模型选择逻辑不变，"已知 provider 的默认模型"表改了 `openai-codex`/`fireworks`/
  `together`/`opencode-go` 四项（`model-resolver.js`）——同 2.1 的说明，只有平台 provider 恰好叫这些
  名字时才相关。
- pnpm 11 的 `minimumReleaseAge`：对发布不满一天的版本，`pnpm install` 会自动往 `pnpm-workspace.yaml`
  写 `minimumReleaseAgeExclude`。本次升级时 0.99.2 刚发布不到一天，这段自动写入没有保留（锁文件不记录
  它，`pnpm install --frozen-lockfile` 照常通过）；下次升级若遇到，同样处理或等满一天再装。

### 2.5 0.99.2 → 1.1.0 核对结果（2026-10-08，S10 U0）

S10 方案写的目标是 1.0.2；开工时 npm `latest` 已是 **1.1.0**（1.0.0 10-01、1.0.1 10-03、1.0.2 10-04、1.0.3 / 1.0.4
10-05、1.1.0 10-07T22:16Z），直接升到 1.1.0，下表覆盖 1.0.0–1.1.0 的全部变更（以 1.1.0 包自带 `CHANGELOG.md` 为准）。
核对方法同 2.4，环境比上一次更接近生产：

- **静态**：两版 `pi-coding-agent` 及其 `@earendil-works/*` 依赖装进仓库外临时目录，逐文件 diff `dist/*.js`/`*.d.ts`/`docs/`，
  跑两版 `pi --help`、`pi --version`。`dist/modes/rpc/{rpc-mode,jsonl,rpc-types}.js`、`modes/json-event.js`、
  `core/session-manager.js`、`core/resolve-config-value.js`、`extensions/index.js`、`utils/version-check.js`、
  `docs/{containerization,rpc,rpc-commands,session-format}.md` 两版逐字相同。下表引用的 `dist/**.js` 行号都是包里
  **模块化**那份（`dist/index.js` 一侧）；CLI 实际跑的是 `dist/bundle/` 里的同源代码。`entry/worker.sdk.test.ts` 与
  `pi-drift.yml` 测的也是模块化运行时加 pnpm 依赖树，不是容器里执行的 bundle——行为结论靠下面两种真实 `pi --mode rpc`
  运行支撑。bundle 里 `chunks/anthropic-messages-*.js` 的 beta 常量集合与 `node_modules` 里 pi-ai 1.1.0 相同。
- **真实运行（开发机）**：Linux + node 22.22，两版 CLI 各跑三种：不带扩展（两轮）；带真实平台扩展 entry 模式（普通一轮、
  调用逐轮投射出的门工具 `accept_s2_api_stock_get` 一轮、`switch_session` 后再一轮、`abort`）；worker 模式（自驱动一轮后
  退出）。上游 `deploy/fake-llm`，内核用一个只实现扩展所调能力的假内核，`settings.json` 写七个 `defaultTools`，
  `models.json` 与 `gen-models-json.ts` 同形。stdout 喂给 `translatePiEvent`，会话文件喂给 `driver.mjs transcript-stats`。
- **真实运行（镜像内）**：用本 PR 的 `deploy/worker-runtime/Dockerfile` 构建 `nexttime-ai-worker-runtime:pi-1.1.0`
  （node 24.21，pi 1.1.0，`npm ci` 装入 `/opt/pi`），在 `--internal` docker 网络上以真实 `entrypoint.sh` 启动 entry / worker
  （不带扩展那一轮用 `--entrypoint pi`），假内核与 fake-llm 跑在同网络的另一个容器里，同样三种运行。这补上了 2.1 / 2.4
  里"需主机验收"行的大部分：镜像内的 flag、`models.json` 路径、默认工具、扩展加载都在 Linux + node 24 上真实跑过；
  仍需主机的是真实模型、真实内核与 egress 代理（见下"主机验收"）。
- 注意：探针进程必须用干净的环境变量启动。开发机环境里有 `AWS_ACCESS_KEY_ID` 时，两版 pi 在未传 `--model` 时都会先选
  `amazon-bedrock` 的模型而不是 `models.json` 里的平台模型（初始模型选择逻辑，两版相同，不是 1.x 的变化）；生产容器的
  环境由 spawn spec 决定，没有这些变量。

结论取值同 2.4。

| 行 | 结论 | 证据 |
|---|---|---|
| `platform-extension/package.json` | 已适配 | 两个字段改为 `1.1.0`，`pnpm-lock.yaml` 随 `pnpm install` 更新（`@anthropic-ai/sdk` 0.124 → 0.129 等传递依赖随之变化）；`check-pi-version-consistency.sh` 通过。pnpm 的 `minimumReleaseAge` 在 1.1.0 发布不满一天时自动写入的 `minimumReleaseAgeExclude` 没有保留（同 2.4 末条） |
| `Dockerfile` 安装方式 | **已适配** | **1.0.1 起 npm 包不再带 `npm-shrinkwrap.json`**（CHANGELOG 1.0.1 "Removed"）。此前 `npm install -g pi@<v>` 的整棵依赖树由 shrinkwrap 钉死；之后全局安装会把 pi 自己的 `^1.x` 范围解析成构建当时的最新版。`pi --mode rpc` 实际执行的代码不受影响：0.99.2 起 `bin.pi` 是 `dist/bundle/cli.js`，自包含的 esbuild bundle，`pi-ai`/`pi-agent-core`/`pi-tui` 已内联，扩展对 `@earendil-works/*` 的 import 由 bundle 的 `virtualModules` 提供；会漂的是 `/opt/pi` 其余部分——bundle 真正的外部依赖（`photon-node`、`typebox`、可选的 aws-sdk crt 签名器）、上游哪天不再打 bundle 时会从 `node_modules` 加载的文件、镜像扫描与审计看到的那棵树。为了同一 commit 两次构建得到相同的文件树，改为 `deploy/worker-runtime/pi/{package.json,package-lock.json}` + `npm ci --omit=dev --ignore-scripts` 装入 `/opt/pi`、`/usr/local/bin/pi` 软链；构建时校验已装 pi 等于 `pi.version`；`check-pi-version-consistency.sh` 增加两条（`pi/package.json` 依赖与锁文件的 pi 版本都等于 `pi.version`）。镜像内 `pi --version` = 1.1.0，`pi-ai`/`pi-agent-core`/`pi-mcp`/`pi-codemode`/`pi-tui`/`chord` 均为锁文件里的 1.1.0。两棵依赖树有小漂移：npm 锁里 `ws` 8.22.0、`@aws-sdk/credential-provider-node` 3.972.84，pnpm 树里 8.21.3、3.972.82（pi 家族两边一致；运行路径是 bundle，影响很小） |
| `index.ts` 默认导出 | 未变 | `core/extensions/loader.js:481-486` 仍是 jiti `{default: true}` + `typeof factory === 'function'`；新增 `ExtensionAPI.registerToolRenderer`（只影响 TUI）；三处真实运行 `-e` 均加载成功，镜像内 `@earendil-works/*` 由 bundle 的 `virtualModules` 提供 |
| `modes/{entry,worker}.ts` | 未变 | 所用事件仍在 `ExtensionEvent`（`types.d.ts:1057`）；`AgentSettledEvent` 新增必填 `aborted: boolean`（`:777-780`）、`ToolExecutionEndEvent` 新增可选 `durationMs`（`:848-857`）——本仓库都不读；`execute()` 返回契约与 `ExtensionToolContext` 不变；`pnpm -r typecheck` 无需改任何代码；真实运行会话文件里没有 `nexttime-*-context` |
| `tool-schema.ts` | 未变 | `loader.js:231-241` object 形状 `parameters` 校验不变 |
| `{entry,worker,interactive}.sdk.test.ts` | 未变 | 具名导出全在；`pnpm --filter @nexttime/platform-extension test` 124/124（与 `pi-drift.yml` 10-04 对 1.0.2 的 124 / 124 一致，S10 方案 §1） |
| `bindExtensions` 的坑 | 未变 | `rpc-mode.js:230` 仍调用，`agent-session.js:2618` 仍在内部 `emit(session_start)`；worker 模式三处真实运行都自驱动一轮、`report_task_result` 后 `exit 0` |
| `Dockerfile` CLI / 环境 | 未变；镜像内已跑 | `--mode`/`--session-dir`/`-e`/`--system-prompt` 不变（`cli/args.js:41,72,99,156`），`resolvePromptInput` 逐字相同（真实运行 system 消息含提示文件标记）；`pi --help` 差异只有 `--tools`/`--exclude-tools` 的 `*` 模式与 `+name`/`-name`、新 `--no-mcp`、`--tui-mode` 默认改 fullscreen、`--provider` 必须配 `--model`（`main.js:360-365`，本仓库两者都不传）；`config.js` agent-dir / `PI_CODING_AGENT_DIR` / `models.json` 解析不变；`engines.node` 仍 `>=22.19.0`；`PI_OFFLINE` 仍关版本检查（`version-check.js:37`）与 RPC 目录刷新（`main.js:765`） |
| `entrypoint.sh` | 未变；镜像内已跑 | `defaultTools` 纯名字列表仍整体替换默认集（`settings-manager.js:90-93`，`DEFAULT_TOOL_NAMES` 仍是四件套）；首条 system 消息 `toolsAdded` 两版逐项相同：7 个内置 + 17 个静态能力工具 + 投射出的门工具，没有 `codemode`/`tool_search`。1.1.0 的 OSC 7501 程序状态只由交互模式的 `ProcessTerminal` 写（`pi-tui/dist/terminal.js`），RPC 模式在加载扩展前就接管 stdout（`main.js:518-523`、`rpc-mode.js:24`），强制 `PI_PROGRAM_STATUS=1` 时 stdout 也没有 ESC 字节。**更正**：2.1 / 2.4 说"stdout 0 行非 JSON"是直接跑 pi 的结果；经 `entrypoint.sh` 启动时，exec pi 之前的四条 `nexttime-selfcheck` 日志在 stdout（不是 pi 写的，两版相同），`container-io.ts` 按非 JSON 行丢弃——这是既有行为，记在这里以免下次误判为 pi 回归 |
| `bridge.ts` | 未变（fixture 已补） | 三种运行、两版、开发机与镜像内：事件类型序列逐条相同，`translatePiEvent` 输出逐条相同，各事件字段集合只多 `agent_settled.aborted` 与 `tool_execution_end.durationMs`；`bridge.test.ts` 加了这两个形状的用例 |
| `host.ts` | 未变 | `rpc-mode.js` 逐字相同：`prompt` / `switch_session` 响应回显 `id`（`data.disposition` / `data.cancelled` 不变），`abort` 响应形状不变；三种运行 `extension_error` 均为 0 |
| `container-io.ts` | 未变 | `dist/modes/rpc/jsonl.js` 逐字相同 |
| `worker-supervisor` spawn spec | 未变 | `PI_CODING_AGENT_DIR`、`getAgentDir`/`getModelsPath`、`<agentDir>/skills`（`resource-loader.js:753`）不变；镜像内从挂进来的 `models.json` 选中 `platform/fake-echo` |
| `gen-models-json.ts` | 未变 | `ProviderConfigSchema` 全部字段可选，`api` 是自由字符串（`model-config.js:171,211`）；唯一新增是可选 `samplingParamsByThinkingLevel`（1.0.2）；1.0.3 的 `azure-openai-responses` → `azure` 只改 provider id，`api` 值不变；`$CAPABILITY_HANDLE` 模板解析成功 |
| `skill.ts` | 未变 | `core/skills.js:9,11` 上限 64 / 1024，`validateName` 不变 |
| `driver.mjs` `transcript-stats` | 未变 | 同一轮真实运行（entry、worker）两版会话文件输出逐字相同（镜像内亦同）；assistant / toolResult 消息多可选 `durationMs`，`read` 结果可能带 `structuredContent`（都不读） |
| 2.2 内置工具全开 | 未变 | `--tools` 仍是覆盖扩展工具的允许清单，1.0.4 起另加 MCP 工具例外与 `*` 模式（本仓库不用 `--tools`）；扩展工具激活条件不变（`agent-session.js:2898-2900`） |
| 2.3 逐轮工具投射 | 未变 | "处理器没改 `selectedTools` 就用实时装载"（`agent-session.js:1590-1598`）、`setActiveTools` 整体替换并忽略未知 / hidden（`:1099-1108`）、`registerTool` bind 后可用且新名字自动激活均不变。新增 `_pendingToolNames`：恢复 / 重载的 transcript 里列着但尚未注册的工具名，注册时重新激活；它在每次 `_runAgentPrompt` 开头清空（`:1387`），早于 `before_agent_start`，不影响投射。真实运行里 `switch_session` 后新会话 `session_start` 再投射一次、门工具照常被调用 |
| **`llm-proxy` `outbound-policy.ts`**（本次补入第 2 节表） | **已适配** | 遗留 123 记的"`anthropic-beta` 白名单绑定 pi 0.99 的取值"。1.0.1 起 pi 对 Anthropic 的中途工具变更改为**按值内联定义**：beta 由 `mid-conversation-tool-changes-2026-07-01` 换成 `inline-tools-2026-09-15`，`tool_addition` 块从 `{tool:{type:'tool_reference', name}}` 变成 `{tool:{type:'tool_definition', definition}}`（pi-ai `api/anthropic-messages.js:119,855,1039-1040`）。只在模型 `compat` 声明 `supportsMidConvoSystemMessages` 与 `supportsMidConvoToolChanges` 时才走这条路；`gen-models-json.ts` 不写 `compat`，所以平台流量今天不发这个 beta（用真实 pi-ai 1.1.0 抓包确认：不开 compat 时请求里没有 beta、工具整表下发；开了时请求带 `inline-tools-2026-09-15` 与内联定义）。但内联定义是一条新的工具声明通道：若只放行 beta 而不看消息里的定义，agent 可以把 `web_fetch` / `mcp_toolset` 之类服务端工具塞进 `tool_addition` 绕过 R-30 / D-29。本 PR：白名单加 `inline-tools-2026-09-15`（保留旧值，给回滚到 `:pi-0.99.2` 镜像用）；`stripProviderServerTools` 对 Anthropic 消息里（以及数组形态的顶层 `system` 里——pi 不往那放，但 R-30 防的是持 Handle 自己拼请求体的进程）的 `tool_addition` 同样只保留客户端工具定义，`tool_reference` 原样保留，其它形状一律剥离并记日志；一条消息的块被剥光会剩 `content: []`、供应商回 400，属于 fail-closed；抓到的真实 pi 1.1 请求经过滤后逐字节不变。OpenAI 两种 api 的工具列表形状 1.x 未变 |
| 文档 | 已适配 | 见 2 节表最后一行 |

1.0–1.1 里本仓库不依赖、但值得知道的变化：

- 交互模式默认 fullscreen（1.0.0）、OSC 7501 程序状态（1.1.0）、codemode 提示词瘦身与 `models.generateImages()`、MCP
  OAuth 加固、`/login` Radius 等，全部只在交互模式或内置扩展里生效；容器里没有 `mcp.json`，MCP 扩展在 `session_start`
  直接返回（`extensions/mcp/index.js:988-991`）。2.4 记的"智能体能写自己的 `<agentDir>/mcp.json`"治理含义不变（2.6 已收紧）；1.0.1 新增的
  项目级 `.pi/mcp.json` 覆盖仍要求项目受信任。
- 1.0.1 起 bash / MCP / codemode 的完整输出临时文件以 0600 创建（容器内单用户，无影响）。
- 1.0.1 / 1.1.0 把若干供应商错误（"model at capacity"、`server_busy`）改为自动重试，1.1.0 按 3.5 字符 / token 估算输入，
  上下文超限失败更少——对平台是放宽。
- pnpm 11 的 `minimumReleaseAge`：本机 `pnpm install` 自动写了 `minimumReleaseAgeExclude`（未保留）；**容器内的
  `pnpm fetch --frozen-lockfile`（worker-runtime 等镜像的 build 阶段）在 1.1.0 发布满 24 小时（2026-10-08 22:16Z）之前
  拒绝这份锁文件**（实测；本次镜像探针构建临时加了 `pnpm_config_minimum_release_age=0`，不入库），CI 的
  `pnpm install --frozen-lockfile` 预计同样；满一天后自然通过，不需要改仓库。

**主机验收**（本 PR 合入、随发版应用之后；结果记 `docs/private/`）：`build-images.sh` 日志里 worker-runtime 那段出现
`npm ci` 且没有 "installs pi … pi.version says …" 报错；`docker run --rm --entrypoint pi nexttime-ai-worker-runtime:pi-1.1.0
--version` 为 1.1.0；运行层页「pi 运行时」一键升级常驻智能体；S1–S4 全过；S5.7 真实模型回归各场景不低于 v0.34.0 一轮的
计数（`host-accept-real-model.md`）。回滚目标是保留的 `nexttime-ai-worker-runtime:pi-0.99.2`（第 7 节）。遗留 422 之后
这个镜像不能再单独作为回滚目标，见第 7 节。

### 2.6 白名单启动（2026-10-23，STATUS 遗留 422）

维护者决定："我们主要要的是 pi agent 核心 runtime，因为外层都要用我们自己去包装控制"；扩展与对接其他系统走平台的
能力包。此前 pi 在入口与 Worker 容器里照常自动发现资源：`/workspace`（智能体自己的 bash / write 能写）里的
`AGENTS.md`/`CLAUDE.md`，`.pi/` 下的扩展、Skill、提示模板、`SYSTEM.md`/`APPEND_SYSTEM.md`、`mcp.json`，以及它的配置目录
`/workspace/.pi/agent`。智能体写进去的东西下次启动生效，平台看不见也管不着。现在 pi 只加载 `entrypoint.sh` 点名的东西。

**不变量**：pi 的资源默认全关，只加载 `entrypoint.sh` 点名的；平台扩展充分利用 pi 的扩展机制，但一律显式传入；
新增的资源类型按关处理。以后升级 pi，按这句判断。启动时运行哪些程序、模型请求发到哪里，同样只由镜像和平台的只读挂载
决定，智能体能写的目录不参与（遗留 1159，见下面「启动时运行的程序」「模型地址」两条）。


| 资源 | 现在从哪来 | 关掉自动发现的开关（pi 1.11.0 `dist/cli/args.js`、`dist/core/resource-loader.js`） |
|---|---|---|
| 系统提示 | `/opt/nexttime/platform/system-prompt.md`（worker-supervisor 写在工作区外、只读挂载）；还没有时用镜像自带的 `default-system-prompt.md` | `--system-prompt <path>` 取代 `SYSTEM.md`；`--append-system-prompt ""` 让 pi 不再找 `<agentDir>/APPEND_SYSTEM.md`（这一项没有专门的开关） |
| 上下文文件 | 无 | `--no-context-files`（`AGENTS.md`/`CLAUDE.md`：配置目录、cwd 与每一级父目录） |
| 扩展 | `-e /opt/nexttime/platform-extension/dist/index.js` | `--no-extensions`（目录发现、settings / package 里的扩展、内置扩展 llama.cpp / codemode / tool-search / mcp） |
| Skill | `--skill /opt/nexttime/platform/skills`（已发布 Skill，worker-supervisor 写） | `--no-skills` |
| 提示模板、主题 | 无 | `--no-prompt-templates`、`--no-themes` |
| MCP | 无（其他系统经内核） | `--no-mcp` |
| 项目级 `.pi/` | 永不受信 | `--no-approve`；镜像设置 `defaultProjectTrust: "never"` |
| 设置、`models.json` | `/tmp/pi-agent`：每次启动删掉重建，`settings.json` 由镜像的 `pi-settings.json` 加上 `models.json` 里各模型的压缩线写成（不合并别处的设置；没有压缩线时逐字节相同），`models.json` 软链到只读挂载 `/opt/nexttime/models.json` | pi 一定读配置目录、且要求它可写（设置锁），没有开关；所以放 tmpfs、每次重建 |

- **会话中途**：智能体能写 `/tmp/pi-agent`。pi 在新建 / 恢复 / 分叉会话、重载时重读配置目录与资源，之前都先发
  `session_shutdown`；平台扩展在这个事件里把目录恢复成启动时的样子（`packages/platform-extension/src/pi-agent-dir.ts`），
  一段对话里写进去的东西带不到下一段。恢复失败时运行时退出（遗留 1159；stderr 记原因和
  `nexttime-runtime check=pi_agent_dir result=fail reason=restore_failed`）；下一条消息会起新容器，目录从头重建。
  pi 正在正常退出时除外，那时没有人再读它。
- **启动时运行的程序**（遗留 1159）：`entrypoint.sh` 在运行第一个外部命令之前自己设 `PATH`，只含镜像里 root 所有的目录；
  用绝对路径的 `node` 启动绝对路径的 `pi`；每个 `curl` 的第一个参数是 `-q`，不读配置文件。启动 pi 之前才把
  `/workspace/.local/bin`（`pip install --user` 的位置）接到 `PATH` **末尾**：智能体装的工具照常能按名字用，与镜像自带
  程序同名时用镜像的（要用自己那份就写全路径）。只能读文件的 Worker 没有 shell，不接这个目录。`node` 带
  `--no-global-search-paths`，模块同样只从镜像里找。Dockerfile 的 `ENV PATH` 是同一个顺序，给 `docker exec` 用。
  `/opt/nexttime/platform-extension` 归 root 所有。以后往脚本里加命令不用写绝对路径，加 `curl` 要带 `-q`。
- **模型地址**（遗留 1159）：平台扩展在每次模型请求发出之前（`before_provider_headers`，含重试与压缩；
  `src/model-address.ts`）核对这次请求的地址和 `api` 就是只读挂载的 `models.json` 给这个 provider 写的，也就是 llm-proxy
  与它在那里说的协议（`api` 决定 pi 用哪个客户端发请求）；
  不是，或者核对不了，运行时退出，请求不发出（stderr：`nexttime-runtime check=model_address result=fail reason=…`）。
  扩展处理函数抛错不会中止请求，所以用退出。这一条是容器内的加固，边界仍是 llm-proxy、出网代理与来源绑定。升级 pi 时核对：这个事件仍在每次请求之前触发并等处理函数返回，
  `ctx.model` 与 `ctx.modelRegistry.getApiKeyAndHeaders` 给出的仍是这次请求用的地址（下面的测试会失败）。
- **扩展的编译缓存**：pi 用 jiti 加载平台扩展，jiti 默认把编译结果缓存在 `/tmp/jiti`，之后在同一容器里再加载时
  直接用缓存文件。智能体能写这里，所以 `entrypoint.sh` 设 `JITI_FS_CACHE=false`，每次都从镜像里的文件编译。这一项
  是下面的文件访问测试发现的。pi 的 CLI 还会打开 node 自己的编译缓存（`/tmp/node-compile-cache`），同样关掉：
  `NODE_DISABLE_COMPILE_CACHE=1`（遗留 1159），文件访问测试另外断言 `/tmp` 里只有 `pi-agent`。`/tmp` 每次启动都是空的，关掉缓存不影响启动速度。
- **会话文件保留**：`/workspace/.pi/sessions` 不动。旧版本写在工作区里的 `/workspace/.nexttime/`、`/workspace/.pi/agent/`
  从此不再被读，主机上留着无害。
- **挂载布局与运行时契约**：worker-supervisor 把系统提示与 Skill 写到 `${NEXTTIME_DATA}/workspaces/.platform/principals/<principalId>/`
  与 `.platform/tasks/<taskId>/`（工作区之外，id 是 UUID，不会与 `.platform` 撞名），只读挂到 `/opt/nexttime/platform`；
  `models.json` 只读挂到 `/opt/nexttime/models.json`。这套布局与镜像 label `ai.nexttime.runtime-contract` 绑定（遗留 422
  起是 2；S11 GO18a 遗留加了 `NEXTTIME_BUILTIN_TOOLS`，2.2，升到 3）：
  worker-supervisor 起容器前读镜像 label，不符（含遗留 422 之前构建的镜像）返回 409 `runtime_image_incompatible`，不动
  正在跑的容器（`packages/worker-supervisor/src/runtime-contract.ts`）；读不到镜像信息时记一行 warn 照常起。再改布局时
  `RUNTIME_CONTRACT_VERSION` 与 Dockerfile 的 label 一起改。
- **守卫测试**：`packages/platform-extension/src/runtime-whitelist.test.ts` 用真实 `entrypoint.sh` 与锁定版本的真实 pi CLI
  （`NEXTTIME_RUNTIME_ROOT` 指向临时目录，代替容器的 `/`；入口 / Worker 模式下设了它脚本直接拒绝启动）。两层：
  - **种资源**：在启动前与会话中途往工作区、`$HOME`、旧配置目录、pi 配置目录里种各类资源，断言 pi 发给模型的系统提示
    与工具、`get_commands` 列表只含平台给的东西。系统提示里 pi 自己加的只有 `model`、`cwd` 两段，`model` 段（1.9.1 起）的内容
    取自配置目录里的 `models.json`，整段比对。它拦得住**种下去的那几类**：开关被改名或去掉、已知类型被重新打开。
    逐个去掉验证过：去掉 `--no-context-files`/`--no-extensions`/`--no-skills`/`--no-prompt-templates`/
    `--append-system-prompt ""`、恢复钩子或启动时重建中的任何一项，都有用例失败。
  - **文件访问**：经 `NODE_OPTIONS=--import` 预加载 `src/test-support/fs-trace.mjs`，记下 pi 进程经 Node `fs` 问过的每个
    路径；在智能体能写的两处（`/workspace`，也是 cwd 与 `$HOME`；`/tmp`，pi 配置目录与 `os.tmpdir()`）出现
    `KNOWN_PI_PATHS` 以外的路径就失败；`/tmp` 本身只许 `lstat`，列目录照样失败（2.7）。新版 pi 开始去找新的文件名、目录，哪怕那里什么都没有，这一条也会失败；去掉
    `--no-context-files` 或 `--no-approve`（pi 会去读配置目录里的 `trust.json`）都会让它失败。只看得到经 Node `fs` 的访问。
  - **启动的程序与模型地址**（遗留 1159）：所有用例都给脚本一个以工作区目录开头的 `PATH`；另有用例在工作区放一套同名程序，
    断言启动（含入口、管理员、Worker 三种模式的完整自检）一个都没运行、工作区里镜像没有的工具仍能用；以及请求的地址或
    provider 与平台给的不符时，请求发出之前运行时就退出。镜像本身（`ENV PATH`、`node` 与 `pi` 的真实位置、属主）由构建时的
    `selfcheck-startup-path.sh` 检查，不对就构建失败。
  - `--no-themes`/`--no-mcp` 仍是纵深防御，没有可观测的断言：主题只影响交互界面；pi 的 MCP 客户端本身是 `--no-extensions`
    已经关掉的内置扩展。
  - `pi-drift.yml` 跑整个包的测试，所以每晚也对 `@latest` 跑这两层。
- **主机核对**：入口容器日志有 `nexttime-selfcheck check=pi_resource_discovery result=off system_prompt=platform skills=<n>`
  （工作区还没发布入口定义时 `system_prompt=default`）。

### 2.7 1.1.0 → 1.11.0 核对结果（2026-12-24）

逐行的证据、方法与要处理的行为变化在 `docs/pi-upgrade-evaluation-2026-12-23.md` 第 3–8 节（含 pi 席位的复测与订正），这里只写结论、
实现时改了什么、评估之后才有的东西。开工时 npm `latest` 仍是 1.11.0（2026-12-21）。行号是 1.11.0 发布包 `dist/` 里模块化那份的。

静态对比兄弟包时要用 `npm pack @earendil-works/pi-ai@<版本>` 或仓库锁住的那份：`pi-coding-agent@1.1.0` 对兄弟包写的是 `^1.1.0`，
在空目录里 `npm install` 会装出新版的 `pi-ai`。

| 行 | 结论 | 证据与改动 |
|---|---|---|
| 版本号 | 已适配 | 五处改成 1.11.0，两份锁文件重生成；`overrides` 删到只剩 `semver`（两处）与 `ws`（根目录），第 3 节的表 |
| `index.ts` 默认导出 | 未变 | `core/extensions/loader.js:528-530` |
| `modes/{entry,worker}.ts`、逐轮工具投射 | 未变 | `typecheck` 不用改代码，SDK 测试全过。`before_agent_start` 从 1.2.0 起也为扩展触发的运行触发，事件多一个 `messageType`；平台扩展不触发这种运行，`entry.sdk.test.ts` 断言人发的消息是 `user` |
| `modes/budget.ts` 压缩的估计 | **已适配** | 1.4.0 起一次摘要的输出上限是模型的 `maxTokens`，不再是预留的 80%；pi 没报用量时按新上限估 |
| `tool-schema.ts` | 未变 | 1.5.0 起参数校验换成 pi-schema，模型看到的报错文字从 `must have required properties …` 变成 `- path: missing` 这种；仓库里没有引用旧文字的测试或提示词 |
| `bindExtensions` 的坑 | 未变 | `rpc-mode.js:249` 调用；1.6.0 起换会话时 `session_start` 不再触发两次 |
| `Dockerfile` CLI / 环境 | 未变 | 用到的开关都在 `cli/args.js:78-271`；`resolvePromptInput` 在 `core/resource-loader.js:114`；`engines.node` 仍 `>=22.19.0`；`PI_OFFLINE` 仍关掉 RPC 模式的目录刷新（`main.js:501`、`:857`）。`pi --help` 新增 `--agent-dir`，不用 |
| `entrypoint.sh`、配置目录 | 已适配 | `defaultTools` 的纯名字列表仍整体替换默认集（`core/settings-manager.js:35`、`:87-92`）。两份 `pi-settings*.json` 加 `"cacheWarming": "off"`：1.5.1 起默认从 `streaming` 变成 `idle`，两次运行之间 pi 会自己发模型请求；平台的 `models.json` 不写 `promptCache`，但供应商 id 与 pi 内置的同名时，平台没列出的内置型号留在 pi 的目录里而且带着它 |
| `bridge.ts`、`host.ts`、`container-io.ts` | 未变；fixture 已补 | 事件类型序列逐条相同；多出 `usage.cost.totalFromProvider`、系统消息的 `sections.model`，带工具调用的助手消息在 `message_start` 时 `content` 为空。启动诊断写 stderr（`rpc-mode.js:233`） |
| `modelRefusalOf` | 未变 | `model-refusal.sdk.test.ts` 全过；`entry.sdk.test.ts` 新增一条：供应商回 402 时，错误原文出现在 `message_end` 里，而且只问一次（遗留 1080） |
| spawn spec、`gen-models-json.ts`、`skill.ts`、`driver.mjs` | 未变 | `getAgentDir` / `getModelsPath` 在 `config.js:517`、`:536`；`models.json` 只多可选字段；`core/skills.js:9`、`:11` 上限仍是 64 / 1024；会话文件仍是 `version: 3`，两个方向都能打开并续写 |
| `outbound-policy.ts` | 未变 | pi-ai 多一个 beta 值 `message-threads-2026-08-12`，只在 `compat.supportsMessageThreads` 或地址含 `api.anthropic.com` 时发，平台都不满足。**不要**把它加进 llm-proxy 的白名单，`gen-models-json.ts` 也不写这个 `compat` 键：它把对话状态放到供应商一侧 |
| 自动发现（2.6，升级门槛） | 没有新增 | `extensions/index.js` 两版相同，仍是四个内置扩展。文件访问用例只多一条：给 `models-store.json` 加锁前逐级 `lstat` 真实路径，看到 `/tmp` 本身。按调用名放行 `lstat`，不加进 `KNOWN_PI_PATHS`，那张表不看调用名，会把以后的列目录一起放过 |
| 模型地址核对（2.6） | 未变 | 对话与压缩都在请求发出前核对，地址或 `api` 不符时退出（pi 席位在真实启动脚本上复测） |
| 改 `session_before_compact` 的 `preparation` | 未变 | 不是 pi 文档写明的用法，`append-only.sdk.test.ts` 守着；下次升级先看它 |

系统提示多了一段（1.9.1）：pi 在自定义提示之后也写 `model` 段，内容是模型的显示名、id 与供应商 id。保留；要去掉得在
`before_agent_start` 里把 `systemPromptOptions.model` 设为 `undefined`，改 `sections` 不起作用。它带来一个评估时没有的结果：
**升级后每个旧对话的第一次模型调用前缀断一次**，整段重写提示缓存；会核对历史的模型先回一次 400，平台去掉更早的推理、在同一个 Turn 里
重问（遗留 1191），人看到的是正常回答。之后照常只在末尾追加。回滚到 1.1.0 时同样断一次。在同一个会话文件上用两版 SDK 交替跑过
（1.1.0 → 1.11.0 → 1.1.0，三种 api，会核对历史的假模型）。

对智能体可见的另外两处：`find` 的路径模式改为相对搜索目录（1.6.0，`src/*.ts` 不再匹配 `pkg/src/a.ts`，要写 `**/src/*.ts`），内置提示词与
Skill 没有教过旧写法；带上下文行的 `grep` 改由 ripgrep 给出上下文（1.5.1），`selfcheck-search-tools.mjs` 加了对应的检查（遗留 1168）。

## 3. 单一版本源

`pi.version`（仓库根目录，纯文本，一行版本号）是**唯一**手改的地方：

- `deploy/worker-runtime/Dockerfile`：`runtime` 阶段 `COPY pi.version` 与 `deploy/worker-runtime/pi/` 的
  `package.json` + `package-lock.json`，`npm ci` 装锁文件里的整棵树，然后比对已装 pi 的版本与 `pi.version`，不等就构建
  失败——镜像机制上不可能装进别的 pi。之所以要一份锁文件而不是 `npm install -g pi@<pi.version>`：1.0.1 起 pi 不再发布
  `npm-shrinkwrap.json`，全局安装的依赖树会随构建时间漂移。pi CLI 本身是自包含 bundle，所以漂的不是它执行的代码，而是
  bundle 的外部依赖与 `/opt/pi` 的文件树（2.5）；锁文件让同一 commit 的两次构建得到同一棵树。锁文件与它的 `package.json` 是
  `pi.version` 之外的两份拷贝，同样由下面的守卫保证一致。
- `packages/platform-extension/package.json` 的 `dependencies["@earendil-works/pi-coding-
  agent"]` 与 `devDependencies["@earendil-works/pi-ai"]`：**没有**做成自动读取——pnpm/npm 的
  package.json 字段只接受字面量版本号，没有"从另一个文件读值"的语法，人为造一个 `postinstall`
  脚本去改写 package.json 会把版本号和 `pnpm-lock.yaml` 的一致性绑到一个额外的构建步骤上，
  超出"机械化"的范围，也可能影响 `--frozen-lockfile` 的可重复性。这两处仍是独立字面量，但由
  `scripts/check-pi-version-consistency.sh` 保证几处（`pi.version`、两个 package.json 字段、
  `deploy/worker-runtime/pi/` 的依赖与锁文件、Dockerfile 是否还在读 `pi.version`）永远一致——`pnpm ci:guards` 与 CI 的 `guards` job
  都跑它，任何一处漏改都会直接挂红，不会静默漂移。
- `packages/agent-host/package.json` 的 `devDependencies["@earendil-works/pi-ai"]`（遗留 900，2026-12-10）：只给
  `model-refusal.sdk.test.ts` 用，agent-host 运行时不装 pi-ai。同样是字面量，同一个脚本校验它等于 `pi.version`。

依赖安全下限：pi 把几个依赖钉死在某个精确版本，那个版本有安全通告时，用两处 `overrides` 抬上去——
`deploy/worker-runtime/pi/package.json`（镜像里的 `/opt/pi/node_modules`）与根目录 `pnpm-workspace.yaml`（pnpm 树）。
这换不掉 pi CLI 实际执行的那份：它内联在 `dist/bundle/chunks/` 里，只有 pi 上游发版才能换。pi 1.11.0 的情况：

| 包 | pi 1.11.0 钉的 | 我们的下限 | override | 在 bundle 里确认内联的那份 |
|---|---|---|---|---|
| `semver` | 7.8.5 | 7.8.6（GHSA-rfgr-cjwv-66j6，版本范围解析的 ReDoS，moderate） | **两处都有** | `grep -l 'SEMVER_SPEC_VERSION'`；仍是 7.8.5，要能控制传给它的范围字符串才能触发，最坏是单个 Worker 容器内的 CPU |
| `ws` | 传递依赖，镜像的锁文件解析到 8.23.4 | 8.23.4（四条 DoS，high，GHSA-8862-65x6-997w 等） | 只在根目录，管内核与 agent-host | `grep -l '_headIndex'` 找不到，内联的早于 8.23.4；pi 只拿它往外连，最坏是单个 Worker 容器内的 CPU 与内存 |
| `undici` | 8.12.4 | 8.12.2（4 条 high） | 1.11.0 起不需要 | `grep -l 'node_modules/undici/'` |
| `minimatch`（连同 `@isaacs/nonrecursive-glob-match`） | 11.0.13（1.1.x） | 11.0.25（1.1.11；GHSA-p9q2-3w37-w9wr、69rp-mmxg-f33g、x3pc-7mcg-p4r2，DoS，moderate） | **两处都有**；11.0.31 起自带打包的 brace-expansion 和 glob-match，这两个包以后出公告，要抬 minimatch 本身 | `grep -l 'GLOBSTAR'`；内联的仍是 11.0.13，最坏是单个 Worker 容器内的 CPU 与内存 |
| `cross-spawn` | 7.1.2 | 7.1.0（Windows 上起批处理文件的命令注入） | 1.11.0 起不需要 | 镜像（Linux）上不出现 |

每次升级 pi：对照新版 `package.json` 的精确版本与这张表的下限，已经不低于下限的删掉对应的 override，再按最后一列看 bundle。
根目录那份由 `pnpm audit` 看着；`deploy/worker-runtime/pi` 的锁文件 `pnpm audit` 读不到，`scripts/pr-gate.mjs release` 另跑
`npm audit`。pi 1.1.0 时期这几个包都要抬，经过见遗留 523、558。

这也是为什么没有用派发文字建议的"Dockerfile ARG"方案：ARG 的默认值仍然是硬编码字面量（除非
再改 `docker-compose.yml` 的 build args，把版本号从 shell 传进去），并没有真正减少一份拷贝，
反而多了一条"构建调用方式必须同步改"的隐性契约，且 Dockerfile 头部注释已经明确"本机无 Docker，
构建未在本机验证"——改变构建调用方式需要主机重新验收，超出本任务范围。`COPY` + `cat`
不需要改任何构建调用（`docker compose build worker-runtime` 还是原来那条命令），风险更小。

## 4. 升级步骤

1. 过一遍上面的耦合面清单，逐条确认新版本是否动了对应的 flag/事件名/schema/校验规则——pi 若发
   CHANGELOG，优先对照 CHANGELOG；没有的话，去 pi 的参考项目源码里核对本清单"用到的 pi API"一列
   列出的具体文件路径（Dockerfile/`bridge.ts` 头部注释里的路径就是上一次这么做时用的坐标）。
2. 改 `pi.version` 一个文件（唯一手改点），跟着改
   `packages/platform-extension/package.json` 的两个版本号字段、`packages/agent-host/package.json` 的 pi-ai 与
   `deploy/worker-runtime/pi/package.json`，再
   `cd deploy/worker-runtime/pi && npm install --package-lock-only --ignore-scripts` 重新生成锁文件
   （`check-pi-version-consistency.sh` 会在下一步提醒你，如果忘了）。
3. `pnpm install`（更新 lockfile）→ `pnpm ci:guards`（含新版本一致性校验）→
   `pnpm -r typecheck`（pi 的 TS 类型变化会在这里先炸，早于运行时）。
4. 跑第 5 节"兼容性测试清单"。`entry.sdk.test.ts`/`worker.sdk.test.ts` 失败时，先看是不是清单里
   "已知的坑"那一条（`bindExtensions`）；确认不是的话，再对照耦合面清单逐条排查具体是哪个 hook/
   API 变了。`bridge.test.ts`/`host.test.ts` 的 fixture 是手写的——即使它们全绿，也不代表 pi 真实
   RPC 输出没变，只代表这两个文件对*假设的*输出格式仍然处理正确；这两个测试没有对应的
   `*.sdk.test.ts` 去跑真实 pi 进程验证 RPC 输出格式本身，是本清单记录在案的已知缺口（S3.10 之后
   如果要补，应该在 `packages/agent-host` 下加一个真正启动 pi RPC 子进程、把输出灌进
   `bridge.ts` 的集成测试，而不是继续扩大手写 fixture）。
5. 核对新版 pi 有没有新增**自动发现**的资源（2.6）。**这是升级的门槛。**
   - 先看 `runtime-whitelist.test.ts` 的文件访问用例：它列出新版在 `/workspace`、`/tmp` 下新去看的路径。再对照 CHANGELOG
     与 `pi --help`：新的上下文文件名、扩展 / Skill / 提示模板目录、新的内置扩展、配置目录里新读的文件，以及对应的关闭开关。
   - 有关闭开关的：加进 `entrypoint.sh`，并在测试里种一份同类资源。
   - 没有开关的：按 2.6 中和它，像 `--append-system-prompt ""` 那样传一个空参数，或者让它落在每次重建、换会话就恢复的
     `/tmp/pi-agent` 里；核对过它只是查看、不会加载，才把路径加进测试的 `KNOWN_PI_PATHS`，并写明理由。
   - 中和不了，就不升级。
   - 测试的种资源一层只认识已知类型，新类型要靠这一步发现、再种进测试。测试失败说明新版碰了平台没给的东西：按上面处理，
     不放宽断言。
6. `deploy/worker-runtime/Dockerfile`/`entrypoint.sh` 那两行"人工"标注的行——本机没有 Docker，
   必须在目标主机走一遍 `docs/runbooks/host-worker-runtime.md` 的验收步骤（`docker run --rm
   nexttime-ai-worker-runtime pi --version` 确认版本号、容器内工具可用性、`models.json`
   路径仍然正确）。这是升级流程里唯一不能在 CI 里做完的一步。
7. `grep -rn "<旧版本号>"` 全仓库（排除 `CHANGELOG.md` 与 `pnpm-lock.yaml`），把上表"文档中写明
   当前 pi 版本的位置"一行列出的文件都改掉（含本文件自己第 1 节），并在第 2 节补一张"旧 → 新核对
   结果"表（格式见 2.1）；历史记录与测试数据里的旧版本号不改。
   控制台「运行层」页写着本版期望的 pi 版本，`platform-runtime` 的三张截图基线要跟着换，否则 PR 的 `web-e2e` 一定红
   （重出的办法见 `docs/runbooks/web-console.md`；差别只该是那一个版本号）。
   同一个依赖波次里，照 2.2 核对镜像里 `fd` 的新版本与安全公告（没有 bot 盯它）。
8. 提 PR，附上：本清单里哪些行验证过、哪些行因为环境限制跳过（比如没有目标主机访问权限时，
   第 6 步只能标记"未验证，需主机验收"而不是假装通过）。

## 5. 兼容性测试清单

升级 PR 至少要跑这些（`pnpm --filter @nexttime/platform-extension test` 覆盖前九个）：

- `packages/platform-extension/src/index.test.ts` —— 扩展加载与模式分发
- `packages/platform-extension/src/kernel-client.test.ts` —— 与 pi 无关的对照组（不应该受升级影响，若这个也炸说明改动范围出了这个包）
- `packages/platform-extension/src/modes/entry.test.ts`、`modes/worker.test.ts` —— 假 `ExtensionAPI` 桩，快、但不接触真实 pi
- `packages/platform-extension/src/entry.sdk.test.ts`、`worker.sdk.test.ts` —— **真实 pi SDK**，本清单里权重最高的两个文件，也是 `.github/workflows/pi-drift.yml` 每晚对 `@latest` 跑的对象（`entry.sdk.test.ts` 含逐轮工具投射用例，见 2.3）
- `packages/platform-extension/src/compaction-line.sdk.test.ts` —— **真实 pi SDK**：对话在哪个长度压缩，放不下时怎么截短（第 2 节 `pi-settings.ts`、`compaction-fit.ts` 两行）
- `packages/platform-extension/src/runtime-whitelist.test.ts`、`pi-agent-dir.test.ts` —— 白名单启动（2.6）：真实 `entrypoint.sh` + 真实 pi CLI，只加载平台给的资源，在 `/workspace`、`/tmp` 下只看已知路径
- `packages/agent-host/src/bridge.test.ts`、`host.test.ts` —— RPC 事件/命令映射的 fixture 测试（见第 4 节第 4 条的已知缺口说明）
- `packages/agent-host/src/model-refusal.sdk.test.ts` —— **真实 pi-ai**：模型调用出错时它写进 `errorMessage` 的文字，
  `modelRefusalOf` 还认得出状态码（第 2 节 `modelRefusalOf` 一行）。失败时先看新版 pi-ai 的 `api/*.js` 怎么拼错误消息，
  再改 `bridge.ts` 的识别，不放宽用例
- `packages/worker-supervisor/src/spawn-spec.test.ts`、`task-spawn-spec.test.ts` —— 容器 env/挂载契约
- `packages/llm-proxy/src/gen-models-json.test.ts` —— `models.json` schema 形状
- `packages/shared/src/skill.test.ts` —— Skill 名称/描述校验规则
- 全仓库门禁：`pnpm -r lint`、`pnpm -r typecheck`、`pnpm -r build`、`pnpm depcruise`、`pnpm ci:guards`
- 镜像构建：`deploy/worker-runtime/` 有改动的 PR 会触发 staging rehearsal，它从源码构建镜像，构建里的自检（2.2）离线跑 pi 的 `find` 与 `grep`
- 人工（见第 4 节第 5 条）：目标主机上 `docker run --rm nexttime-ai-worker-runtime pi --version`
  与 `docs/runbooks/host-worker-runtime.md` 的验收步骤

## 6. 漂移检测（自动化）

`.github/workflows/pi-drift.yml`：每晚（UTC 03:17）+ 手动 `workflow_dispatch`，在一次性 checkout
里把 `@earendil-works/pi-coding-agent`/`@earendil-works/pi-ai` 覆盖成 `@latest`（**只在这个
runner 自己的工作目录里改，从不 `git commit`/`git push`——`pi.version` 与仓库里的 package.json
版本号完全不受影响**），跑 `packages/platform-extension` 的 `typecheck`（2026-10-01 起；vitest 剥掉类型，
只改类型的破坏它看不见）与完整测试套件（含上面两个 `*.sdk.test.ts`），任一失败即算漂移，打印 pinned/latest 版本 diff 到 job summary。失败时开/更新**同一个**带
`pi-drift` label 的 issue（标题 `pi drift: <latest 版本号> breaks <n> tests`；用 `gh issue
list --label pi-drift` 查是否已有未关闭的，有就编辑标题/正文+追加评论，没有才新建）；转绿时自动
关闭该 issue。agent-host 的 `model-refusal.sdk.test.ts` 不在这里跑：它在升级 PR 里随新版本号跑（第 5 节）。这个 workflow **没有** `pull_request`/`push` 触发器，永远不会出现在任何 PR 的
required checks 里，`ci.yml` 完全不受影响。

**成功路径（S10 U1）**：上游 `@latest` ≠ `pi.version` 且全部通过时，开 / 更新**同一个**带 `pi-upgrade-available`
label 的 issue（"pi X 可升级、兼容测试通过"——它只是提醒，不开 PR；升级仍走第 4 节）；`pi.version` 追上后自动关闭。
每次检查（通过或失败）的结论还会写进 ReleaseChannel 记录（`operations.md` §16），控制台据此在概览提醒"pi 待发版"或
"pi 不兼容"，并在运行层「pi 运行时」卡片显示「上游最新 pi」。

**与控制台运行层页的「pi 运行时」卡片是两回事**。本节上面说的"漂移"是"pinned `pi.version` vs npm 上的
`@latest`"（升级值不值得做，由 nightly workflow 的 issue 提醒——一个 pi 版本要进生产，必须走第 4 节
的升级 PR，随发版一起交付）；控制台卡片问的是另一件事——"主机上的常驻智能体，是不是已经跑在**本版**
期望的 pi 上"，并给出把它们升上去的一步操作：

- **本版期望的 pi**：内核镜像内置的 `pi.version`（`packages/kernel/Dockerfile` 拷到 `/app/pi.version`，
  `PI_VERSION_FILE` 指向它）——与 `deploy/worker-runtime/Dockerfile` 安装 pi 用的是同一个文件，同一次发版
  构建出来，**不出网、不需要人工拷贝任何 CI 产物**（2026-09-26 之前读的是需要人工拷贝的
  `pi-drift.json`，从未有人拷过，卡片因此永远显示"未知"——已删除）。
- **活动镜像里的 pi**：活动运行时镜像自带的 `ai.nexttime.pi-version` label。它只有经
  `scripts/build-images.sh` 构建才是真实版本（否则是 `dev`，卡片会直接给出构建命令）。
- **一键升级**：两者一致时，卡片按 `runtime_inventory` 的 `needsRebuild` 显示"一键升级 N 个常驻智能体"
  （中影响确认 → `roll_entry_containers` 全量：空闲的立即停止、下一轮对话时用新镜像重建，会话历史与工作
  目录保留；正在跑一轮的不打断，在它下一轮开始时收敛）。
- **镜像还不是本版的 pi**：卡片给出 `sh scripts/build-images.sh worker-runtime`（发版应用脚本已包含）。

所以一次 pi 升级在主机上的完整路径是：升级 PR 合入 → 发版 → 主机按 `release.md` 应用（`build-images.sh`
构建带真实标签的运行时镜像）→ 运行层页「pi 运行时」一键升级常驻智能体 → S1–S4 验收。

**依赖更新**：pi（`@earendil-works/*`，`packages/platform-extension` 下那两个包）不接受任何 bot 版本更新——
2026-09-25 起仓库不再用 Renovate，也没有 Dependabot 版本更新配置（见 `docs/runbooks/automation.md`
"依赖更新怎么做"）；万一 Dependabot 安全更新碰到这两个包，`.github/workflows/auto-merge.yml` 会打
`needs-review` 标签、不自动合并——仍然要走上面第 4 节的升级步骤和第 5 节的测试清单。`deploy/worker-runtime`
的 Docker 基础镜像（`node:24-bookworm-slim`）锁定在 24.x，按 digest 引用它在 GHCR 的副本（`deploy/image-mirrors.json`），
升级时手动改：改清单里的 digest，并在同一个 PR 里改全部引用（`node scripts/guards/image-mirrors.mjs` 会列出来），
推送顺序见 `.github/workflows/image-mirror.yml` 头部注释。

## 7. 回滚

pi 本身没有运行时"回滚"的概念（它不是一个常驻服务，是每次 spawn 容器时装进镜像的 CLI）——回滚
单位是**镜像 tag**：

1. `deploy/worker-runtime` 镜像每次构建都应该打上包含 `pi.version` 值的 tag（例如
   `nexttime-ai-worker-runtime:pi-1.1.0`），而不只是浮动的 `nexttime-ai-worker-runtime:latest`
   ——本仓库当前 `docker-compose.yml` 的 `worker-runtime` 服务只打了不带版本号的
   `image: nexttime-ai-worker-runtime`（build-only, 见该服务自己的注释），升级 PR 落地时应该
   在主机验收步骤里手动把新镜像也打一个带版本号的 tag 再切换 `worker-supervisor` 的
   `WORKER_IMAGE` 引用，保留旧 tag 至少一个发布周期，坏了直接把 `WORKER_IMAGE`
   改回旧 tag、重启 `worker-supervisor`——常驻入口容器与一次性 Worker 容器都是下次 spawn 才
   用新镜像，不需要重建正在跑的容器。
   - **平台设置 `activeRuntimeImage` 才是"当前用哪个镜像"的权威**（设置值；未设时才回落到
     worker-supervisor 的 `WORKER_IMAGE` env 缺省）。有活动镜像设置时，改回旧 tag 的正路是
     `rollback_runtime_image`（改回上一个 `platform_settings` 版本）或
     `set_active_runtime_image '{"image":"nexttime-ai-worker-runtime:pi-<旧版本>"}'`——两者都要求目标
     在 `list_runtime_images` 的清单里、且在 `WORKER_IMAGE_ALLOWLIST` 里（否则 409
     `image_not_in_inventory` / `image_not_allowed`），所以**旧 tag 要先留着并加进 allowlist**，
     只剩 digest 的旧 build 回不去；只改 `WORKER_IMAGE` env 在已设过活动镜像的平台上不生效。
     已运行的入口容器在自己的下一次 Turn 自然重建，`roll_entry_containers` 可加速空闲容器；
     `pi_drift`（运行层页「pi 运行时」卡片）会显示活动镜像的 pi 版本与本版期望是否一致。细节见
     `operations.md` §13。
   - 遗留 422（白名单启动）之前构建的镜像（包括保留的 `pi-0.99.2`）没有 `ai.nexttime.runtime-contract=2` label，之后版本的
     worker-supervisor 拒绝用它起容器，内核也拒绝把它设为活动或回滚到它（409 `runtime_image_incompatible`，2.6；
     `operations.md` §13）。所以从这一版起，到下一次 pi 升级之前，**只回滚运行时镜像**用不了，只能整版回滚：代码、镜像、
     worker-supervisor 一起回到同一版本。反过来只回滚 worker-supervisor、不回滚镜像也不行：旧 worker-supervisor 不挂
     `models.json`，新镜像的启动自检以 `check=models_json result=fail reason=empty_mount` 退出。
   - S11 GO18a 遗留把契约升到 3（评审员只读内置工具，2.2）。同理，那之前构建的契约 2 镜像不能再设为活动或回滚到，只能整版
     回滚。只回滚 worker-supervisor 也不行：旧的 worker-supervisor 拒绝契约 3 的镜像，而且它的 spawn schema 是严格的，
     新内核给评审 Task 带的 `builtinTools` 会让它回 400。
   - pi 1.1.0 与 1.11.0 的镜像都是契约 3，所以这次**可以只回滚运行时镜像**。旧镜像不用另外保留：发版应用的镜像清理会留下上一版的
     （`scripts/prune-images.sh`）。平台扩展在镜像里，会一起回到构建那个镜像时的版本。在检出根目录：
     1. `.env` 加一行 `WORKER_IMAGE_ALLOWLIST=nexttime-ai-worker-runtime:pi-1.1.0`，再
        `docker compose up -d --no-build --no-deps --wait worker-supervisor`；正在跑的入口容器和 Worker 继续跑，它启动时重新登记。pi 1.11.0
        这一版起 `docker-compose.yml` 才把这个变量传给 worker-supervisor，在更早的版本上写了也不起作用。
     2. 运行层页对 `:pi-1.1.0` 点「设为活动」（`set_active_runtime_image`），再点「现在重建」（`roll_entry_containers`），或等每个人的下一轮。
     3. 换回来：「回滚到上一个镜像」（`rollback_runtime_image`；按钮灰着就对新镜像点「设为活动」），再「现在重建」。**下一次发版之前
        要换回来**，否则新版本装好了，入口和 Worker 还在旧镜像上（「pi 运行时」卡片会显示不一致）。最后删掉第 1 步加的那行，
        再重建一次 worker-supervisor：留着它，旧镜像就一直能被设为活动。
     - 两个方向各让每个旧对话断一次缓存（§2.7）。旧镜像如果建于 v0.76.0 或更早（遗留 1191 之前），退回期间还有两处不同：
       会核对历史的模型拒绝旧对话的每条消息，新开的对话在实时状态变过或容器换过之后也一样，换回来之后都恢复；成员权限变小
       不会清掉旧对话里已写的状态，需要清掉就让该成员开新对话（`release.md` §3.272）。
       从 v0.77.0 升上来的平台，留下的旧镜像已经带着 1191 之后的平台扩展，没有这两处不同。
     - 比遗留 1193 早的镜像不认识按模型设的自动压缩线，对话会长到 `models.json` 里写的
       上下文长度减 16,384 才压缩（`operations.md`「上下文长度与自动压缩」），所以这只是等修复期间的过渡。
     - staging 演练在 pi 版本变了的时候自动走一遍这三步，旧镜像上跑 S1（`staging-rehearsal.md` 第 2 节表）。
2. 代码侧回滚：`git revert` 升级 PR（`pi.version`、两个 package.json 字段、`pnpm-lock.yaml`
   一起回退），重新构建镜像。
3. `.github/workflows/pi-drift.yml` 本身不涉及运行时，不需要回滚流程——它只在还没合并升级 PR 时
   持续提醒"什么时候能升"。（`.github/dependabot.yml` 已不存在，#287 决定不恢复：常规依赖升级不交给
   bot、按波次手动做，见 `development-tasks.md` §S3.15；这里不再有 bot 提醒。）
