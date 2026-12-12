# 内核事务里等外部调用的规则（遗留 1074）

协调线程 2026-12-11 定。规则、守卫和登记的调用点都在这里；守卫的代码是
`packages/kernel/src/substrate/tx-external-call/`，计数守卫是 `scripts/guards/tx-external-calls.mjs`。

## 1. 规则

**A 档（禁止）。** 事务已经持有别的会话可能要的锁之后，不等任何出进程的调用。

- 锁指：`for update` / `for share` 读出的行、已经更新的已有行、advisory lock（共享的也算：要排它锁的一方会等它）、
  会和并发插入撞上的唯一键。
- 不算的只有一种：只有这次调用的重复才会要的一次性行或键，例如消费掉的连接密钥、自己这次请求的幂等键。重复的一方
  等完只会被拒，或拿到同一个结果，不挡别的工作。同一个事务里只要还有别的锁，就按那些锁算。
- 出进程的调用指：门、worker-supervisor、llm-proxy、所有者给的地址、MCP、附件解析服务。

两种改法：

- **(a) 收集后做。** 事务里只记下要做的外部动作，提交后再做。外部动作失败不回滚已提交的状态，靠已有的回收器、对账或吊销兜底，
  并在代码里写明靠哪一个。先例：`terminateTaskWith` 自己的事务提交后再停容器，`cancel_task` 在 dispatch 事务里取消、
  `afterCommit` 里停（第 12 处）、`advanceGoalRun` 收集 `attempts` 后再起、dispatch 的 `afterCommit`、`action-executor`
  先在事务里读，再在事务外 `apply`。dispatch 的 `afterCommit` 失败时，调用的那行审计照留，另记一行 `afterCommit: true`、
  `outcome: 'failed'`，只记调用方收到的码和状态；409 也记 `failed` 不记 `refused`（`refused` 表示调用没生效），
  数调用次数的读取不算这一行（遗留 1089）。
- **(b) 先问后锁。** 必须先问外部才知道写什么时：先问（不开事务，或只开只读短事务读输入），再开事务、加锁，
  复核回答所依据的输入没变（状态、版本、来源集合），再写。复核不过就不写：返回「已变化，再来一次」或排到下一拍，不在锁里重问。

**B 档（登记后允许）。** 事务里没有 A 档那种锁（只插了自己的新行，或只读），等一个只读、有上限的调用。条件：

- 上限 ≤ 30 s。这比 1069 定的事务空闲上限（300 s）留了十倍余量，也是 1069 池注释里「事务开着时最长的外部等待」。
- 调用点包在 `externalCallInTransaction('B', '<为什么不拆>', () => …)` 里。
- 登记数只降不升。

**两档都不是的，按 A 档算。** 事务里没有锁，但等的调用会改外部状态（不是只读），或者没有上限，不满足 B 档条件，
就按 A 档登记、阶段出口前改掉。例：`invoke_worker` 起 WorkerRun、`cancel_task` 停容器，原先都在 dispatch 事务开着时调
worker-supervisor；这两个能力自己的行在各自的短事务里先提交了，dispatch 事务不持锁，但它占着一条池连接等一个会改状态的调用
（第 11、12 处，已改到 `afterCommit`）。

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
| 生产里出现没登记的调用 | 不拦，每个调用点只打一行警告（内核日志），用来发现测试没走到的路径。警告写端口和方法名、直接 `fetch` 只写 HTTP 方法，加上调用位置；不写参数、地址和路径（所有者地址的路径里可能有密钥，内核日志 agent 读得到） | 内核进程 |
| 登记写明档，两档的数和基线一致 | `scripts/guards/tx-external-calls.mjs` 对照 `scripts/guards/tx-external-calls-baseline.json`；`externalCallInTransaction` 只按自己的名字调用，裸名只许出现在 `import`、`export` 的花括号列表里（不改名，不当值传、赋值或写进对象），每处登记都数得到 | CI `guards`、`pnpm ci:guards` |
| 登记数只降不升 | `scripts/guards/ratchet-shrinks.mjs` 拿基线和 base 分支比；要升，评审在 PR 上加 `ratchet-raise` 标签并说明理由 | CI `guards`（PR） |
| 新事务都走助手 | 写着 `BEGIN` 的字符串只许出现在 `adapters/db/` 和上面三个手开事务的文件里 | `scripts/guards/tx-external-calls.mjs` |

写代码时：

- 事务开着时要等外部，先照第 1 节改；确实属于 B 档的，用 `externalCallInTransaction('B', 原因, fn)` 包起来，同一个 PR 里改基线。
- 事务里启动、但事务不等它的工作（后台 drain、发了不等的推送），用 `outsideTransaction(() => …)` 启动，它自己的外部调用就不算在这个事务上。
- 新的外部端口在它进入应用对象的地方用 `guardExternalPort`（或给函数用的 `guardExternalFunction`）包起来，不包在适配器里。
  这样测试注入的假客户端也会被查到。

- 登记只管登记时最里层的那个事务。一个事务的主体里再开事务（另一条连接）时，外层也在等内层等的调用，
  外层要在自己那一层另外登记（`externalCallInTransaction` 包住开内层事务的那一步），档按外层自己持有的锁算；
  只在内层登记，守卫会按外层报。

**查不到的。** 守卫分不出 A、B 档：Postgres 的行锁记在元组上，不在 `pg_locks` 里（只有发生等待时才出现）。
所以档由作者在调用点写明，内核席位审。按「持有 `PoolClient` 的函数里出现了哪些客户端调用」做静态检查，会把 `afterCommit`
闭包误报（闭包写在同一个函数里，但在提交后才跑），所以不做。
内层事务的主体里起的工作，内层提交后才调外部、外层还在等它的，也查不到：调用时的作用域是已经关了的内层，
逐层往外查到它就停，外层不算。

## 3. 现在登记的调用点

全套内核测试在 `throw` 模式下跑出来的，加上读代码补的（测试没走到、生产会警告的路径）。表里每一行是一类调用点，
「登记数」是这一行在代码里有几处 `externalCallInTransaction`（基线数的就是它）。草案编号沿用草案：1–9 是草案列的，
10 起是守卫跑出来的。A 档 0 个登记点、B 档 12 个，与基线一致。

| 草案编号 | 调用点 | 登记数 | 等什么（上限） | 事务里持有 | 档 | 改法 | 何时 |
|---|---|---|---|---|---|---|---|
| 1 | `task/service.ts` `recordWorkerRunUsage`（遗留 1046） | 0 | supervisor 停容器 | `tasks`、`worker_runs` 行 | — | 已改：事务里只记下结束的 WorkerRun，llm-usage 路由提交后再停（`stopTerminatedWorkerRunContainers`）。停失败时 Handle 已吊销，容器到 worker-supervisor 自己的时限结束 | #1762 |
| 2 | `change-plan/verify.ts` `verifyChangeSegment` | 0 | 门健康探测（3 s，所有门并行） | 分段行 `for update` | — | 已改（(b)，一轮三步）：短事务里做核验前的检查（找不到、已撤销、被取代、冷却），读出要探测什么（各系统的状态、每个门的地址和凭据、依赖的包，合成一个 `basis`，凭据只进哈希）；不占连接探测；再开事务锁分段行，重做检查、重读要探测什么，`basis` 相同才写，不同就什么都不写、整轮重来，连续 3 轮都变了报 409 `change_plan_changed`。两轮同时跑，后写的在锁下看到冷却、不写。手动核验（`verify_change_segment`）的 dispatch 事务里只做检查，整轮在 `afterCommit` 里；安装后、应用管理员提议后的那次本来就在提交后 | #1766 |
| 3 | `goal/step-files.ts` `checkStepFiles`（拆成 `judgeStepFiles`、`askStepFiles`） | 0 | supervisor `keepTaskDirs`（30 s） | 目标行 + 步骤行 | — | 已改：推进的事务里只记下要问哪些 Task 的目录（`judgeStepFiles` 返回 `ask`，那一步这轮不起），提交后不占连接一次问完（`askStepFiles`），再开事务推进一轮、读回答。回答按 Task 记：再推进时来源变了（上游换了 Task）就问新的，连续 3 轮都还有要问的就报错、下一轮重来。留着问题的那轮不写下次 tick（领取的租约会把运行带回来），也不清失败计数（遗留 356）：问不到时推进照旧报错、由 advancer 计数，问之前那轮做的已经提交 | #1767 |
| 4 | `connection-handlers.ts` `create_connection` 的 `resolveManifestOperations` | 0 | OpenAPI、MCP `tools/list` 或门的 `describe_operations`（15 s） | 无：随第 10 处挪到提交后，不开事务读（持着这个秘密的会话锁） | — | 已改：同第 10 处 | #1769 |
| 5 | `goal/review.ts` `runReviews` 的 `keepTaskDirs` | 0 | 同第 3 处 | 目标行 + `lockSteps` | — | 已改：同第 3 处，同一个问题列表。评审者这轮不起，记下被评审步骤的 Task，提交后和第 3 处的一起问，下一轮按回答挂载；`running` 再等、没答的不挂载，同原来 | 同第 3 处 |
| 6 | `request-action-handler.ts` `runObserve` | 1 | 门 `observe`（15 s） | 只插了自己的 Activity；调用前只读 | B | 登记保留 | — |
| 7 | 同文件，待批路径的 `simulate` | 0 | 门 `simulate`（15 s） | 门的 self_connection 共享 advisory lock（`gateEndpointBinding`；暂停、恢复、地址变更要排它锁）；Handle 调用方还有授权人的共享锁、StepRun 与会话、Handle 的 `for share`（吊销、目标取消要等它）；自己插的 ActionRequest 和幂等键 | — | 已改：事务里只建请求，`simulate` 在 `afterCommit` 里问（`simulateForApprovalCard`），补到结果上，脱敏（遗留 185）跟着挪、答案和失败原因都过。问之前在自己的短事务里照执行器复核：门还在、地址没变、平台没停用这个 Operation 或暂停这条连接，否则卡片上写不可用和原因、不问门。Handle 调用方的结果封存改在提交后查：命中时请求照样立着、调用报 withheld（同 `invoke_worker` 的等待结果） | #1764 |
| 8 | `gate-instance-handlers.ts` 自接入门的清单（预览重新同步、刷新治理） | 0 | 门 `describe_operations`（15 s） | 门的 self_connection 共享 advisory lock（`assertSelfConnectionNotSuspended`；平台暂停要排它锁） | — | 已改（(b)）：dispatch 事务里做检查（门在、没接到平台实例、没被暂停、有声明过的清单）并读出门的地址和凭据（`prepareSelfConnectedManifest`），提交后不占连接问 `describe_operations`、比摘要（`describeSelfConnectedGate`），再开事务重做这些检查（重新拿共享锁），地址和凭据相同才往下比对、写（`confirmSelfConnectedManifest`），不同报 409 `manifest_changed`「再预览一次」，什么都不写；中途被暂停的报 `self_connection_suspended`。接到平台实例的门不问门，照旧在事务里做完 | #1766 |
| 9 | 健康探测：`platform_status` 的 healthz | 0 | HTTP healthz（2 s） | 无 | — | 已改：读库在事务里，探测和备份状态在 `afterCommit` 里 | #1762 |
| 9 | 同上：`get_gatekeeper`、`test_gate_instance` | 2 | 门 health（3 s）；`test_gate_instance` 再加 `describe_operations`（15 s） | 无，调用前只读 | B | 登记保留 | — |
| 10 | `connection-handlers.ts` `create_connection` 的 `storeConnectedAccount` | 0 | 门上存成员凭据（15 s，写） | 消费掉的连接密钥行、落地的新行 | — | 已改（先存后落库，门侧撤回）：dispatch 事务里只做检查（秘密只读、不消费；卡片只读，取凭据格的主人），提交的只有调用的审计行。提交后在不开事务的连接上试拿以秘密盐为键的会话锁（`adapters/db/session-lock.ts`；拿不到立刻 409 `connection_secret_in_use`，「正被另一次连接使用」），短事务复核秘密，事务外再跑一次出站检查、读清单、存凭据，再开事务重做会变的检查（连接器三态、平台实例、秘密没被占、没用于提议）、消费秘密、落库，写 `gatekeeper.self_connected`。落库被拒，或存凭据的结果不明（超时、请求可能已发出后断连、读不懂的回答；只有「没发出去」和门的 3xx/4xx 拒绝算没存，`gateCallChangedNothing`）时，先从门上撤回凭据（`deleteConnectedAccount`，尽力；撤回失败打一行只带工作区、阶段和封闭集错误码的 warn，并在原错误末尾说凭据留在了或可能留在了门上，HTTP 报错的 `details.credentialLeftOnGate` 同时带 `stored` 或 `possibly_stored`），再在自己的短事务里写 `connection.not_created`（阶段、错误码、格主、`credentialStored`（`true` 或 `'unknown'`）、`credentialRemoved`），最后抛原错误；锁握到撤回做完。落库事务跑完、`COMMIT` 报错时，换一条连接按盐查 Gatekeeper：查到的正是这次落下的，就当连接已建成，照常返回、不撤回、不记 `not_created`。秘密没消费、可再用。撤回删的是 `(门, 格主)` 那一格：自接入的门只认一个秘密，同一地址上别的成功落库用的必然是同一个盐，已被这把锁排除。同一个秘密同一时刻只有一次 `create_connection` 往外发（预览、提议先发后消费，不在这把锁的范围里） | #1769 |
| 11 | `handlers.ts` `invoke_worker` | 0 | supervisor `spawn`，失败时回收的 `terminate`（写） | dispatch 事务不持锁，Task 自己的行在各自的短事务里先提交 | — | 已改：事务里只做 `prepareWorkerInvocation`（定义、配额、插入排队的 Task），起 WorkerRun 在 `afterCommit` 里。起失败时 Task 记 `spawn_failed`、调用报错，调用的审计行已提交、指向这个 Task；提交后、起之前内核停了，Task 停在 `queued`，由回收器的 `spawn_lost` 收 | #1764 |
| 12 | `handlers.ts` `cancel_task` | 0 | supervisor `terminate`（写） | 同上 | — | 已改：取消 Task（`cancelTaskRow`）在 dispatch 事务里、和审计行一起提交，停 WorkerRun（`reapLiveWorkerRunsWith`）在 `afterCommit` 里；先定 Task、后收 run 的顺序不变。收 run 时先在一个短事务里把所有活着的 run 转成 terminated、吊销 Handle 树，再逐个停容器（同遗留 1046 的预算停止；#1765 随 #1764 评审的可选项改），停容器再久 Worker 也调不了能力 | 同上 |
| 13 | `platform/runtime.ts` 运行时镜像的六处读（`tryListImages`、`tryListResidents`、`list_runtime_images`、`set_active_runtime_image`、`rollback_runtime_image`、`roll_entry_containers` 的列表） | 6 | supervisor 镜像、常驻容器列表（30 s） | 无，或在锁设置行之前 | B | 登记保留 | — |
| 14 | `platform/runtime.ts` `roll_entry_containers` 的 `stopResident` | 0 | supervisor 停常驻容器（30 s，写） | 每个 principal 的会话 advisory lock，新 Turn 在等它 | — | 已改：锁本身当「正在换」的标记（`platform/entry-container-rolling.ts`）。dispatch 事务里只算要换谁，提交后逐人做：不开事务拿锁、短事务查进行中的 Turn、事务外停、放锁（放锁失败或没持有就销毁连接，锁随会话走）；发消息不再拿这把锁；入口 Turn 投递前 `pg_try_advisory_xact_lock` 探一下，拿不到就抛 `EntryContainerRollingError`、走 outbox 重试（按 info 记）。最坏情况停完后还要等约 32 s，发出后约 1 分钟才开始 | #1768 |
| 15 | `gate-address-change-handlers.ts` 预览、提议的 `describeNewHost` | 1 | 新地址的 `describe_operations`（15 s） | 无，提议消费密钥之前只读 | B | 登记保留（批准路径本来就在 `afterCommit` 里问） | — |
| 16 | 凭据在位询问（`credentialPresence`，遗留 513）：`list_pending`、`get_action`、目标读 | 2 | 门（3 s，答案缓存） | 无，只读 | B | 登记保留 | — |
| 16 | 同上：`propose_goal`（新提议、重放） | 0 | 同上 | 每个请求人的提议 advisory lock | — | 已改：事务里只读库（门的地址与连接盐、内存里还没过期的答案，`checkPlanAuthority`），要问门的那一步作为 `accountHints` 交回调用方；`propose_goal` 在 `afterCommit` 里问、补在结果的提示最后。只有对人的调用（`servesPerson`）有这一步，Handle 调用方的结果和封存时机不变。账户提示不进目标行、修订、outbox、审计，也不进重放：重放提交后再问一次 | #1765 |
| 16 | 同上：`revise_goal_run`、采纳规划器的修订（`adoptRevision`） | 0 | 同上 | 目标行 + 步骤行 | — | 已改：同上，`revise_goal`、`decide_plan_revision` 在 `afterCommit` 里问 | 同上 |

**查到但不算的。**

- `outboundTargetGuard` 在事务里解析 DNS（门地址变更预览、`create_connection` 的 dispatch 事务；`create_connection` 提交后紧挨着读清单再查一次）。它不是对门、supervisor 这些进程的调用，守卫不看；
  解析器自己的超时是上限。
- 嵌套连接：`invoke_worker` 的前半（`prepareWorkerInvocation`）在外层 dispatch 事务占着一条池连接时，再从同一个池取连接开短事务。
  池满时外层等内层的连接，要等到 1069 的取连接上限（30 s）报错。这不是外部调用，记在这里；起 WorkerRun 挪到提交后，前半已经
  不必自己提交，可以改在 dispatch 事务里做。改了以后排队 Task 的插入和 dispatch 一起提交、一起回滚：现在 dispatch 回滚（比如
  审计写入失败）会留下一个没有 WorkerRun 的排队 Task，60 s 后由 `spawn_lost` 失败掉。这是下一步，不在清 A 档的范围里。
  `cancel_task` 的这种嵌套随第 12 处去掉了。
