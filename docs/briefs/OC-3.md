# OC-3 交接：读数对照检查的提示词与旅程

写于 2027-01-01，随 OC-1（#2043）。只写账本和方案里没有的；与代码冲突时以代码为准。
方案：`docs/reading-compare-check-design-2026-12-31.md`（下面的「第 N 节」都指它）。

## 1. 开工条件

- OC-2 已合入：提示词不早于确认卡能把这种检查说清楚。
- 真实模型一轮约 1 到 3 美元，派之前核余额；能不能派听协调线程的。

## 2. 看哪几节

- 必读：第 6.3 节（给写计划的一方的五条指引）、第 3.5 节（已知限制与第二轮旅程的准备）、第 10 节最后两段。
- 现在能写成什么样：`node scripts/task-brief.mjs OC-3` 之后看 `packages/shared/src/goal-plan.ts` 的 `ObserveCompareCheckSchema`，和 `scripts/lib/accept-s2-goals.sh` 的 S19（一份真的跑得通的计划）。

## 3. 做什么，改哪些文件

1. **入口提示词** `ontology/entry-agent.yaml`（「Write checks the user can confirm」那一条附近）与 **规划器提示词** `ontology/goal-planner.yaml`。OC-1 一个字都没改，现在两边都不知道有这种检查。
2. **能力说明**：`packages/shared/src/capabilities.ts` 里 `propose_goal`、`revise_goal`、`get_goal` 的 description。OC-1 只让 schema 收它，说明文字没提。改完跑 `pnpm contract:snapshot`。
3. **旅程提示词** `deploy/accept-s2/journeys/images.txt`、`patrol.txt`：采集那一步加读数对照。盘点可以对容器总数、全部容器名；巡检可以对容器总数、停着的容器名单。日志审查 `logs.txt` 不加。
   加了之后，「我抽查过」那条本人确认里已被检查覆盖的部分拿掉。
4. **主机升级说明**两条：已有工作区要采用带新提示词的内置包版本，才写得出这种检查；回滚底线见 `release.md` OC-1 那一节。

## 4. 会踩的坑

- **写路径之前先用同样的参数看一次。** 字段名写错要等 Worker 跑完才知道（`observed_field_never_there`），代价是那一步白做。入口有 `observe_operation`；规划器什么都看不了，所以它只该原样保留已有的检查，不新写。
- `goal-planner.yaml` 一改，内核下次开规划轮时会自己发布新版本；入口提示词要工作区采用内置包的新版本才生效，两边不同步是正常的。
- 计划检查会当场拒的写法，提示词里讲一遍比让模型试错便宜：
  - 这一步没有声明 `outputSchema`，或 `reading.path` 不在里面；
  - 路径里有像凭据的字段名（`login.password` 这类）；
  - 空回答也能得出值的写法（`length(@)`、`keys(@)`、`to_string(@)`），`state == 'x'` 这类得真假的写法，以及 `{…}`、`merge`；
  - 关系和类型对不上：`same_set` 两边都要是标量的列表。
- 挂在目标级的 `acceptance` 里会被 schema 拒。它只能写在 Worker 步里。
- 计划检查放得过、跑起来总是没看成的写法，也要讲：
  - `a || b`：两边的字段都得存在，有一边从来没有就算没看成；
  - `a[?x==null]`：JMESPath 里不带反引号的 `null` 是个字段名。给 `null` 加上反引号；`a[?!x]` 也行，但会把空串、`false` 和空名单一起算进去；
  - `a[?x][?y]`：第二个筛选落在每一项上，永远选不到东西。写成 `a[?x && y]`，或者 `a[?x] | [?y]`。
- **对不上永远不交给规划器**（I-OC9）：有一步因为读数对不上而失败时，规划器不会被叫起来。别在它的提示词里教它处理 `reading_differs`。
- 它不改变目标怎么结束（I-OC7）：没有目标级平台检查的只读目标照旧是「已汇报」。提示词别写成「加了它就算达成」。
- 提示词一长，`packages/platform-extension/src/compaction-line.sdk.test.ts` 的那条线会动，改完量一次。
- 采集放在那一步的最后做，读完就报告，时间差最小。

## 5. 怎么验收

- prompt-contract 守卫；假模型的 S19 照旧过。
- 真实模型跑巡检、盘点两条：检查真的写了出来、路径写对、两边对上。
- **对照用现成的对答案脚本**：`deploy/accept/journey-check.mjs` 照旧直接读 Docker。平台内的检查说对上、脚本却在同一个字段上报 `wrong_reading` 或 `miss`，这一轮判失败。
- 席位：pi、主机/CI，以 `review-route` 为准。

## 6. 要谁定的事

- 对不上里有多少是漂移、没看成有多常见：这一轮记下数来，协调线程据此看 D5、D6、D11 要不要撤回。
- 第二轮旅程由谁发、什么时候发：维护者。
