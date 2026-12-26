# 线上契约约定（Wire Contract Conventions）

> 2026-09-08 决定。解决全项目复审（`docs/code-review-2026-09-04.md` §5）登记的语义漂移：同一个词在不同层有不同形状，或同一个概念在不同层用不同的词。软件能跑，但契约不稳定，web / platform-extension / 验收脚本 / 门协议各自猜。以下是**规则**，实现 PR 按此逐项对齐；此后新增 capability 必须遵守，S3.7「语义一致性校验」把它做成 CI 检查。

## 1. 词表（Vocabulary）

| 词 | 唯一含义 | 禁止的用法 |
|----|----------|-----------|
| `idempotencyKey` | **调用方**为一次 capability 调用提供的去重键（`request_action` / `invoke_worker` 的参数；落库为 `action_requests.idempotency_key` / `tasks.idempotency_key`，按 `(on_behalf_of, sid)` 加 `explicit:` 前缀限定）。同键重放返回同一结果，不论那个结果是否已终态；换一个新键就是一次新调用（per-call nonce）。调用方不传时内核按 (sid\|principal, 目标, 参数哈希) 派生一个 `auto:` 前缀的默认键，它只对**仍在途**的行去重——行终态后同样的调用是新意图（2026-10-02 复审 R-53 / R-54，决定 D-12）。目标步骤里的 Worker 发起的 `request_action` 不用这两种键：身份是该步骤的业务动作身份（步骤、门、Operation、参数摘要，S11 GO3c / I-G4），跨尝试去重；已执行、在途或结果不明（未被决定重新执行）的行被重放，调用方的 `idempotencyKey` 不另立身份。`send_chat_message` 的 `idempotencyKey` 是一条消息的身份，范围是它的 Chat（落库为 `chat_messages.idempotency_key`，遗留 673）：同键同文字返回已发出的那条（`changed: false`），同键换文字或换发送人是 409 `idempotency_key_reused`；不传时不派生默认键。 | 不得用于门协议里由 ActionRequest 派生的执行键 |
| `actionRequestId` | 一个 ActionRequest 的 id。门协议 `/gate/apply` 的执行预占键就是它——字段名就叫 `actionRequestId`，不叫 `idempotencyKey`。 | — |
| `actionKind` | **仅** ActionDescription 里的展示对象 `{ tag, label }`（cloudflare-os 类型原样）。 | 不得把裸字符串叫 `actionKind` |
| `actionKindTag` | 动作种类的裸标识字符串（= `actionKind.tag`）。策略（`set_auto_approved_action_kind`）、事件、聊天卡片、审计里承载的都是它。 | — |
| `resourceType` / `resourceId` | Grant 指向的资源种类与 id（当前 `'gatekeeper'`；将来 `'worker_definition'`、`'skill'`）。`capability_grants.capability` 改名为 `resource_type`；`grant_capability` / `revoke_capability` 参数改为 `resourceType` + `resourceId`（原 `scope` 里的 id 提为一等字段；#288 起 `grant_capability` 不再接受 `scope`——库里的 `capability_grants.scope` 列从未被任何授权判定读取，不存在按它收窄的机制，新授权写 `{}`，历史行经 `CapabilityGrantWire` 回显为"范围备注"，仅供查看）。R-26 / D-14 起 `grant_capability` 只接受 `resourceType: 'gatekeeper'` 加必填 `resourceId`（控制台能展示与撤销的唯一一种）；通配（`resource_id` 为空）与其他种类只剩历史行，仍照旧参与匹配。 | Grant 不再借用「capability」这个词——capability 只指注册表里的能力名 |
| `mode`（capability 注册表） | 治理类别，四值：`observe`（治理意义上的读：不审批、不出草稿）、`write`（平台内即时状态变更，审计、无审批）、`propose`（产生**待人类发布/批准**的草稿或请求：`propose_*`、`request_connection`、`propose_ontology_change`）、`execute`（有后果、由人有意触发或受策略约束的动作：经门作用于外部系统并按策略审批，或发布、授权、接入、批准这类人类通道上有治理分量的动作）。2026-10-02 复审 D-08 放宽了 `execute` 的定义文字，标签本身不改（多个消费方按它分支）。 | `assert_fact` / `record_decision` / `invoke_worker` / `report_*` / `cancel_task` / `register_source` / `submit_observations` 等即时写操作不得标 `propose`，改 `write` |
| `sideEffects`（capability 注册表，D-08） | 这次调用是否改变任何状态（平台内的表、可审计的记录、经门的作用）。显式标在 `mode` 说不清的条目上——少数 `observe` 能力会写（调门并记录观察到的 Fact、租用上下文条目、记录探测结果）；不标则按 `mode` 推：`observe` 无副作用，其余都有，非 `observe` 不得标 `false`。读取一律用 `capabilityHasSideEffects()`；角色检查（auditor 只读，D-07）与审计默认视图都用它。契约快照里每条都带解析后的值。 | 不得用 `mode === 'observe'` 当只读判据 |
| `adminAgentOnly`（capability 注册表，S11 AA2） | 只有管理员智能体的 Handle（`admin_agent` 会话）能调用：读平台跨工作区状态的 `platform_state_*`（组 `platform_state`）。注册表自检强制它与组 `platform_state` 双向对应，且只能是 Handle 通道、无副作用的 `observe`，不带 `scope` / `minRole` / `actsForPerson`；人的控制台、服务 API key、平台管理员会话、任何别的会话的 Handle 都调不到（授权层与 dispatch 各拒一次，后者留 `admin_agent_only` 审计行），服务 Handle 与 CLI 也签不进去。契约快照里标 `adminAgentOnly: true`。 | 不得用它标会写的能力；不得给人的通道开一个同义的平台读 |
| `mode`（Operation，门侧） | 不变：`observe` / `execute`（设计 §7.4）。两处 `mode` 的取值集合不同，靠类型名区分：`CapabilityMode` vs `OperationMode`。 | — |
| `kind` | 只用于**类型判别**字段（`principals.kind`、`chat.message.kind`、`ChatMessageContent.kind`）。 | 不得用作"种类描述"的自由文本 |
| `origin`（草稿，S11 AA3a，遗留 293） | 一个 Skill / Procedure / WorkerDefinition / OntologyVersion 版本是从哪个通道起草的：`human`（人的通道，或人自己的动作——装能力包、应用变更段、CLI）、`agent`（不是人：智能体会话经 Handle，或服务 Principal 的 API key 经人的通道——自动化凭证）、`platform`（内核自己的模板，没有调用方——新工作区的入口模板、平台元本体、目标规划器的定义）。由内核按调用通道和调用方 Principal 的种类推出，调用方不能传；写入后不可改（库触发器）。之前写的行没有它，线上省略该字段。与 `proposedBy`（哪个 Principal）互补，不是同义词。 | 不得从 `proposedBy` 的 Principal 种类倒推；不得作为参数接收 |
| `fromTrigger`（C-006，TR1） | 一个 GoalRun、Task 或 ActionRequest 是由哪个定时任务的哪一次运行发起的：`{ triggerId, triggerName, triggerRunId }`，`triggerName` 是读的时候的名字。只在由 Trigger 发起的对象上出现，别的省略；由内核写入，调用方不能传。GoalRun 上从 TR3 起有值，Task 与 ActionRequest 上从 TR4 起 | 不得叫 `origin`（那个词已是草稿的起草通道）；不得作为参数接收 |
| `goalRun`（Task，C-038） | 这个 Task 为哪个 GoalRun 做、在它里面的位置：`{ goalRunId, planRevision, stepKey?, checkKey?, round? }`，只是引用。只在 Task 属于某个目标、且读者按 `get_goal` 的规则读得到那个目标时出现；经 Handle 读的，Handle 要有 `get_goal` 才带 | 不得在它里面重复目标的状态、陈述或验收结论；不得作为参数接收（`list_tasks` 按目标筛选用 `goalRunId`） |
| `usedAttachments`（C-005，AT0） | 一轮（Turn）读了哪些附件的哪些部分：每项 `{ attachmentId, filename, locators }`，由平台从这一轮实际的读取记下（`read_attachment` 的调用、整段内联进提示词的文本、给了模型的图片），是观察。AT2 之前每一轮都是 `[]` | 不得由模型或调用方报告、不得作为参数接收；模型在回答里说的依据以后另起字段，不与它混用；不得叫 `citations` / `sources`（`Source` 已是认识论模型里的对象） |
| `rows.sheet`（C-005，AT4） | 附件定位 `rows` 指一个工作表的两种写法：`#` 加数字永远是位置（从 1 数，只数读到的工作表）；其余按名字精确匹配。名字长成 `#3` 的、超过 100 字符的工作表只能按位置指；`#0`、`#03` 这类写法也是位置，指不到任何工作表。平台自己写出的位置（错误的 `location`、审计、内核日志）一律写 `#<n>`，名字只给上传人和他的智能体（`docs/attachment-parser-design-2026-12-11.md` 7.4、D-P7）。读与写只用 `packages/shared/src/attachment.ts` 的 `readAttachmentSheetRef`、`attachmentSheetOrdinalRef` | 不得在错误位置、审计或日志里写工作表名；不得把 `#` 加数字当名字去匹配 |
| `*At` | 时间戳一律 ISO 8601 UTC 字符串（`createdAt`、`expiresAt`、`observedAt`）。 | 线上不得出现 epoch 数字或 `Date` 对象序列化差异 |

## 2. 标识（Identity）

- 单资源结果返回**资源对象**，其主键字段一律叫 `id`；不再在顶层重复 `taskId` / `actionRequestId` / `connectionRequestId`。
- 结果里**引用另一资源**时用 `<resource>Id`（`taskId`、`workerRunId`、`gatekeeperId`、`chatId`）。
- 创建/提议类 capability 的结果 = 被创建的资源对象（含 `id`、状态字段、`createdAt`）。
- 不返回数据库原始行：snake_case 列名不出现在线上；投影函数在 application 层，一处定义。
- 给智能体看的平台状态（`platform_state_*`，S11 AA2）按**形状白名单**逐字段投影，不展开（spread）源对象：每个字符串字段都有形状（枚举、模式或 ISO 时间戳），不合形状、像 IP 字面量或像凭证（`findSuspectedSecrets` 的值模式）的值丢掉或只计数，从不原样透传；地址、命令、显示名、管理员写的自由文本、别的工作区的 id 与名称、别人的登录名一律不出现（用计数代替）。`packages/shared/src/capabilities.test.ts` 在 schema 层守住「字符串必须有形状、名字像地址或秘密的字段只能是枚举/数字/布尔」。

## 3. 信封（Envelopes）

- 列表类 capability（`list_*`、`find_*`、`get_chat_history`、`query_*`）统一返回 `{ items: T[], nextCursor?: string }`。不返回裸数组，不返回 `{ skills: [...] }` 这类按资源命名的键。
- 分页参数统一 `limit`（有上限，超出按上限截断并在结果 `truncated: true` 标记，而非静默）、`cursor`。
- 成功响应：HTTP `200 { ok: true, result }`，WS JSON-RPC `result`；错误：HTTP `{ ok: false, error: { code, message, details? } }` 与 WS `error: { code, message, data? }`，两侧的 `code` 词表一致（F10 已对齐）。`details` 只在该 `code` 有结构化半身时出现（S5.1 `ontology_violation`：`{ reason, linkType, sourceType, targetType, expected }`），永远是对 `{ code, message }` 的加法，客户端不得依赖它存在。`create_connection` 的任何拒绝（不论 `code`）都可能另带 `details.credentialLeftOnGate`（`'stored'` 或 `'possibly_stored'`，`packages/shared/src/wire/connection.ts`）：凭据已经或可能存到了门上、撤回没成，控制台据此提示去门上清掉或用同一个连接密钥再接一次；它与该 `code` 自己的 `details` 并列，只在 HTTP 上有，WS 与 MCP 靠错误 `message` 末尾的同一句话。
- 服务端推送事件的 payload 与对应资源对象**同形**（`task.updated` 推的就是 Task 对象或其精确子集，不另造形状）。
- 关联 ID（遗留 87，加法、可选）：HTTP 请求头 `x-correlation-id`、WS JSON-RPC 请求帧顶层 `correlationId`；8–64 位
  `[A-Za-z0-9_-]`，不合法即由服务端另铸，从不因它拒绝请求；HTTP 响应头回显实际采用的 ID，审计 `payload.correlationId`
  记同一个值。它只用于追踪，是调用方自报、非权威的线索（不证明因果，按它查审计须同时按工作区过滤），不是凭证、不进 Handle scope（`packages/shared/src/correlation.ts`，`runbooks/observability.md`）。
- WS 上只有两个方法不是能力：`authenticate`（首帧认证）与 `ping`（心跳，遗留 672）。其余方法都是能力注册表 `chat` 组的能力，经 `dispatchCapability`，有审计。`ping` 认证后才能调，参数 `{}` 或省略，结果 `{}`；不读库、不进 dispatch、不记审计，只证明这个 socket 和内核还在应答。认证前发 `ping` 与任何非 `authenticate` 首帧一样，回 `-32001 must authenticate first` 并关闭（`packages/kernel/src/interfaces/ws/server.ts`）。

## 4. 版本与兼容

- 1.0 之前：破坏性对齐一次到位，同一 PR 内更新全部消费者（web、platform-extension 两种模式、fake-llm 场景、`accept_s1.sh` / `accept_s2.sh`、运行手册），主机验收通过后合入。
- 1.0 之后：线上契约改动走 `docs/` 下的变更记录 + 兼容期；S3.7 的校验脚本从 `packages/shared` 的 Zod schema 生成"契约快照"，PR 中的快照差异必须在描述里逐条说明。

## 5. 校验（S3.7 落地方式）— **已实现（feat/contract-guards，2026-09-08+）**

- `packages/shared`：每个 capability 都有 `resultSchema`（`packages/shared/src/capabilities.ts`，每个注册项都有，S3.7 之前只有 `get_operation_stats`），列表结果复用 `listEnvelope(itemSchema)`；共享的资源 schema 库在 `packages/shared/src/wire/*.ts`（一处定义，`resultSchema` 与 `events.ts` 的 WS 推送事件共用）。`dispatchCapability`（`packages/kernel/src/application/gateway/dispatch.ts`）在 `KERNEL_VALIDATE_RESULTS=1` 时用它校验每次调用的真实返回值，生产环境不设（零成本、零行为变化）；kernel 测试（`vitest.config.ts`）与 CI `test` job 都设了这个变量。
- 契约快照：`pnpm contract:snapshot`（`scripts/contract-snapshot.mjs`）把所有 params/result schema 与 `PlatformEventSchema` 序列化到 `docs/contracts/{capabilities,events}.json`（确定性，key 排序）；`pnpm contract:check` 生成到临时目录 diff，CI `quality` job 跑这个，漂移时报错并提示重新生成。
- 词表守卫：`scripts/guards/vocabulary.mjs`（`pnpm ci:guards` 本地路径 + CI `quality` job 独立步骤）五项检查：裸字符串字段名 `actionKind`（仅限 action-description.ts 外）、`idempotencyKey` 出现在 gatekeeper 协议、注册表里 `mode: 'propose'` 与 `propose_`/`request_` 名字前缀双向对应（例外：`request_action`）、`paramsSchema`/`resultSchema` 键不准 snake_case（例外：内嵌的 Operation 清单字段）、`list_*`/`find_*`/`query_*`/`get_chat_history` 的结果必须是 `listEnvelope`。`scripts/guards/vocabulary.test.mjs` 单测每个探测器。
- 详细实施记录、推导 `resultSchema` 时顺带修的线上契约违规清单、"已注册未实现" capability 名单：`docs/development-tasks.md` S3.7 自己的"已完成"条目。

## 6. 实施顺序

1. `packages/shared`：`CapabilityMode` 四值、`resultSchema` + `listEnvelope`、字段改名（`actionKindTag`、`resourceType`/`resourceId`、门协议 `actionRequestId`）。
2. kernel：注册表 mode 重标、handlers 投影函数统一、grants 迁移（列改名）、门客户端字段改名。
3. gatekeeper-base 与两个门实例：`/gate/apply` 字段改名。
4. platform-extension、web、fake-llm、验收脚本、运行手册同 PR 更新。
5. 主机跑 `accept_s1.sh` + `accept_s2.sh`。
6. 契约快照 + 词表守卫进 CI（S3.7）。
