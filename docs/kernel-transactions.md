# 内核事务里等外部调用的规则（遗留 1074）

协调线程 2026-12-11 定。规则、守卫和登记的调用点都在这里；守卫的代码是
`packages/kernel/src/substrate/tx-external-call/`，计数守卫是 `scripts/guards/tx-external-calls.mjs`。

## 1. 规则

**A 档（禁止）。** 事务已经持有别的会话可能要的锁之后，不等任何出进程的调用。

- 锁指：`for update` / `for share` 读出的行、已经更新的已有行、advisory lock、会和并发插入撞上的唯一键。
- 出进程的调用指：门、worker-supervisor、llm-proxy、所有者给的地址、MCP、附件解析服务。

两种改法：

- **(a) 收集后做。** 事务里只记下要做的外部动作，提交后再做。外部动作失败不回滚已提交的状态，靠已有的回收器、对账或吊销兜底，
  并在代码里写明靠哪一个。先例：`terminateTaskWith` 自己的事务提交后再停容器（从 `cancel_task` 进来时外层的 dispatch
  事务还开着，见第 3 节）、`advanceGoalRun` 收集 `attempts` 后再起、dispatch 的 `afterCommit`、`action-executor`
  先在事务里读，再在事务外 `apply`。
- **(b) 先问后锁。** 必须先问外部才知道写什么时：先问（不开事务，或只开只读短事务读输入），再开事务、加锁，
  复核回答所依据的输入没变（状态、版本、来源集合），再写。复核不过就不写：返回「已变化，再来一次」或排到下一拍，不在锁里重问。

**B 档（登记后允许）。** 事务里没有 A 档那种锁（只插了自己的新行，或只读），等一个只读、有上限的调用。条件：

- 上限 ≤ 30 s。这比 1069 定的事务空闲上限（300 s）留了十倍余量，也是 1069 池注释里「事务开着时最长的外部等待」。
- 调用点包在 `externalCallInTransaction('B', '<为什么不拆>', () => …)` 里。
- 登记数只降不升。

**两档都不是的，按 A 档算。** 事务里没有锁，但等的调用会改外部状态（不是只读），或者没有上限，不满足 B 档条件，
就按 A 档登记、阶段出口前改掉。例：`invoke_worker` 起 WorkerRun、`cancel_task` 停容器，都在 dispatch 事务开着时调
worker-supervisor；这两个能力自己的行在各自的短事务里先提交了，dispatch 事务不持锁，但它占着一条池连接等一个会改状态的调用。

dispatch 的「一个能力调用一个事务」不为 B 档拆，因为审计、RLS 上下文、Handle 结果的封存（`sealWithholds`）都依赖同一个事务。

**不算外部调用的：**

- 进程内的内存操作；
- 发 WebSocket 帧而不等回答（TurnStarted 就是这样做，为的是不在 outbox 事务里等）；
- 读本地文件（模型目录）。

**阶段出口条件。** S11 出口前，A 档登记数为 0。

## 2. 机器怎么查

| 查什么 | 怎么查 | 在哪 |
|---|---|---|
| 事务开着时调了外部 | 事务的主体在作用域里跑（AsyncLocalStorage）：`withWorkspace`、`withPlatform`，以及手开事务的三处：outbox 投递、待批请求过期、启动时的 Turn 恢复。端口在进入应用对象的地方包一层检查：gateway 的四个 `set…Deps`、`configureTaskRuntime`、目标推进器的 `stepFiles`、组合根建的门客户端和 worker-supervisor 客户端。Node 自带的 `fetch` 由 `undici:request:create` 诊断通道看着 | `substrate/tx-external-call` |
| 测试里出现没登记的调用 | `KERNEL_TX_EXTERNAL_CALL=throw`（内核的 vitest 配置设了）：端口调用直接抛 `ExternalCallInTransactionError`；直接 `fetch` 由 `vitest.setup.ts` 在这条测试结束时报错 | 内核测试 |
| 生产里出现没登记的调用 | 不拦，每个调用点只打一行警告（内核日志），用来发现测试没走到的路径 | 内核进程 |
| 登记写明档，两档的数和基线一致 | `scripts/guards/tx-external-calls.mjs` 对照 `scripts/guards/tx-external-calls-baseline.json` | CI `guards`、`pnpm ci:guards` |
| 登记数只降不升 | `scripts/guards/ratchet-shrinks.mjs` 拿基线和 base 分支比；要升，评审在 PR 上加 `ratchet-raise` 标签并说明理由 | CI `guards`（PR） |
| 新事务都走助手 | 写着 `BEGIN` 的字符串只许出现在 `adapters/db/` 和上面三个手开事务的文件里 | `scripts/guards/tx-external-calls.mjs` |

写代码时：

- 事务开着时要等外部，先照第 1 节改；确实属于 B 档的，用 `externalCallInTransaction('B', 原因, fn)` 包起来，同一个 PR 里改基线。
- 事务里启动、但事务不等它的工作（后台 drain、发了不等的推送），用 `outsideTransaction(() => …)` 启动，它自己的外部调用就不算在这个事务上。
- 新的外部端口在它进入应用对象的地方用 `guardExternalPort`（或给函数用的 `guardExternalFunction`）包起来，不包在适配器里。
  这样测试注入的假客户端也会被查到。

**查不到的。** 守卫分不出 A、B 档：Postgres 的行锁记在元组上，不在 `pg_locks` 里（只有发生等待时才出现）。
所以档由作者在调用点写明，内核席位审。按「持有 `PoolClient` 的函数里出现了哪些客户端调用」做静态检查，会把 `afterCommit`
闭包误报（闭包写在同一个函数里，但在提交后才跑），所以不做。

## 3. 现在登记的调用点

全套内核测试在 `throw` 模式下跑出来的，加上读代码补的（测试没走到、生产会警告的路径）。编号沿用草案：1–9 是草案列的，10 起是守卫跑出来的。
A 档 10 处、B 档 15 处，与基线一致。

| 处 | 调用点 | 等什么（上限） | 事务里持有 | 档 | 改法 | 何时 |
|---|---|---|---|---|---|---|
| 1 | `task/service.ts` `recordWorkerRunUsage`（遗留 1046） | supervisor 停容器 | `tasks`、`worker_runs` 行 | — | 已改：事务里只记下结束的 WorkerRun，llm-usage 路由提交后再停（`stopTerminatedWorkerRunContainers`）。停失败时 Handle 已吊销，容器到 worker-supervisor 自己的时限结束 | 本 PR |
| 2 | `change-plan/verify.ts` `verifyChangeSegment` | 门健康探测（3 s，按系统依次、系统内并行） | 分段行 `for update` | A | (b)：先在事务外读分段、探测，加锁后复核门集合、状态、冷却、是否被取代，变了就不写 | 阶段出口前，单独一个 PR |
| 3 | `goal/step-files.ts` `checkStepFiles` | supervisor `keepTaskDirs`（30 s） | 目标行 + 步骤行 | A | 推进返回「要查步骤文件」和来源集合；提交后问 supervisor，带回答再推进一次，来源集合相同才用 | 阶段出口前，和第 5 处一个 PR |
| 4 | `connection-handlers.ts` `create_connection` 的 `resolveManifestOperations` | OpenAPI、MCP `tools/list` 或门的 `describe_operations`（15 s） | 消费掉的连接密钥那一行 | B | 登记保留 | — |
| 5 | `goal/review.ts` `runReviews` 的 `keepTaskDirs` | 同第 3 处 | 目标行 + `lockSteps` | A | 同第 3 处 | 同第 3 处 |
| 6 | `request-action-handler.ts` `runObserve` | 门 `observe`（15 s） | 只插了自己的 Activity | B | 登记保留 | — |
| 7 | 同文件，待批路径的 `simulate` | 门 `simulate`（15 s） | 自己插的 ActionRequest；同一幂等键的并发重放在唯一键上等它 | B | 登记保留 | — |
| 8 | `gate-instance-handlers.ts` `readSelfConnectedManifest`（预览重新同步、刷新治理） | 门 `describe_operations`（15 s） | 无，调用前只读 | B | 登记保留 | — |
| 9 | 健康探测：`platform_status` 的 healthz | HTTP healthz（2 s） | 无 | — | 已改：读库在事务里，探测和备份状态在 `afterCommit` 里 | 本 PR |
| 9 | 同上：`get_gatekeeper`、`test_gate_instance` | 门 health（3 s）；`test_gate_instance` 再加 `describe_operations`（15 s） | 无，调用前只读 | B | 登记保留 | — |
| 10 | `connection-handlers.ts` `create_connection` 的 `storeConnectedAccount` | 门上存成员凭据（15 s，写） | 消费掉的连接密钥行、落地的新行 | A | 待设计：先落库提交、再存凭据，存失败时连接要有可见的「凭据未存」状态；或门侧能撤回、先存后落库 | 阶段出口前 |
| 11 | `handlers.ts` `invoke_worker` | supervisor `spawn`，失败时回收的 `terminate`（写） | dispatch 事务不持锁，Task 自己的行在各自的短事务里先提交 | A（两档都不是） | 起 WorkerRun 挪进 dispatch 的 `afterCommit` | 阶段出口前 |
| 12 | `handlers.ts` `cancel_task` | supervisor `terminate`（写） | 同上 | A（两档都不是） | 停容器挪进 `afterCommit` | 阶段出口前，和第 11 处一个 PR |
| 13 | `platform/runtime.ts` 运行时镜像的六处读（`tryListImages`、`tryListResidents`、`list_runtime_images`、`set_active_runtime_image`、`rollback_runtime_image`、`roll_entry_containers` 的列表） | supervisor 镜像、常驻容器列表（30 s） | 无，或在锁设置行之前 | B | 登记保留 | — |
| 14 | `platform/runtime.ts` `roll_entry_containers` 的 `stopResident` | supervisor 停常驻容器（30 s，写） | 每个 principal 的会话 advisory lock，新 Turn 在等它 | A | 待设计：锁的用意是换容器时不让新 Turn 用旧容器；可改成锁里只标记「要换」，提交后停，Turn 起之前看标记 | 阶段出口前 |
| 15 | `gate-address-change-handlers.ts` 预览、提议的 `describeNewHost` | 新地址的 `describe_operations`（15 s） | 无，提议消费密钥之前只读 | B | 登记保留（批准路径本来就在 `afterCommit` 里问） | — |
| 16 | 凭据在位询问（`credentialPresence`，遗留 513）：`list_pending`、`get_action`、目标读 | 门（3 s，答案缓存） | 无，只读 | B | 登记保留 | — |
| 16 | 同上：`propose_goal`（两处：新提议、重放） | 同上 | 每个请求人的提议 advisory lock | A | 账户提示挪进 `afterCommit` 补到结果上 | 阶段出口前 |
| 16 | 同上：`revise_goal_run`、采纳规划器的修订（`adoptRevision`） | 同上 | 目标行 + 步骤行 | A | 同上 | 阶段出口前，和 `propose_goal` 一个 PR |

**查到但不算的。**

- `outboundTargetGuard` 在事务里解析 DNS（门地址变更预览、`create_connection`）。它不是对门、supervisor 这些进程的调用，守卫不看；
  解析器自己的超时是上限。
- 嵌套连接：`invoke_worker`、`cancel_task` 都是外层 dispatch 事务占着一条池连接，里面再从同一个池取连接开短事务。
  池满时外层等内层的连接，要等到 1069 的取连接上限（30 s）报错。这不是外部调用，记在这里，第 11、12 处挪进 `afterCommit` 后
  `invoke_worker`、`cancel_task` 的这种嵌套也随之消失。
