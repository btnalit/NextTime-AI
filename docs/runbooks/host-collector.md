# Runbook：host-collector（部署 `host-inventory` 采集器）

对应任务：`docs/development-tasks.md` S3.3（采集器 `host-inventory` + 五个写入能力）。设计依据：
`docs/graph-ai-middle-platform-design.md` §5.1.3（Source/Observation/Fact 模型）、§7.8（采集器）、
`ontology/ops-assets-v1.yaml`（S3.1，本采集器观察的领域包）。

已有的相邻工作示例：`docs/runbooks/add-gatekeeper.md`（门的接入流程——本采集器不是门，不产生
ActionRequest，不经审批）；`docs/runbooks/add-domain-pack.md`（领域包发布机制——本文档 §2 用到）。

## 0. 前置条件

- 目标主机已完成 `docs/runbooks/host-bootstrap.md`（数据目录、`secrets/`）与
  `docs/runbooks/key-rotation.md` §（Handle 签名密钥对 `handle.key`/`handle.pub` 已生成——
  `issue-service-handle` 用同一对密钥签发）。
- 已有一个 workspace 与至少一个 owner Principal（`docs/runbooks/host-gatekeepers.md` §4 有取得
  `WORKSPACE_ID`/`OWNER_ID` 的完整步骤，本文档复用同样的取得方式）。
- `docker-compose.yml` 已包含本任务新增的 `docker-socket-proxy-collector`/
  `collector-host-inventory` 两个服务块（见该文件自己的注释）。

## 1. 步骤 A：发布 `ops-assets` 领域包（若尚未发布过）

`submit_observations` 的身份键校验（`application/gateway/ingest-handlers.ts`）要求每个
ObjectType 在这个 workspace 当前可见的本体命名空间里存在——没有发布过 `ops-assets` 域包的
workspace，采集器第一次提交就会对每一个 ObjectType 收到 400
`unknown_object_type`（`ObservationIdentityError`）。

```bash
docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js seed-domain-pack \
  --workspace <WORKSPACE_ID> --principal <OWNER_ID> --pack-name ops-assets --file-name ops-assets-v1.yaml
# domain pack published: ops-assets (id=<uuid>, version=1)
```

幂等：对同一个 `--pack-name` 再跑一次会发布下一个版本（`version=2`），不会报错，也不会影响已发布
的 Object/LinkType（S3.1 自己的验收："同内容再发布得 v2"）。

**S3.4（RAGFlow KnowledgeBase/Document 观察，可选）**：需要本采集器的 phase 4
（`collectors/host-inventory/src/ragflow.ts`）时，接着发布 `ontology/ops-assets-v2.yaml`——同一个
`--pack-name ops-assets`，只换 `--file-name`：

```bash
docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js seed-domain-pack \
  --workspace <WORKSPACE_ID> --principal <OWNER_ID> --pack-name ops-assets --file-name ops-assets-v2.yaml
# domain pack published: ops-assets (id=<uuid>, version=2)
```

v2 完整携带 v1 的每一个 ObjectType/LinkType（同 identityKey，未改动），只新增 `KnowledgeBase`/
`Document`/`Dataset` 与 `part_of (Document -> KnowledgeBase)`/`served_by (KnowledgeBase ->
Gatekeeper)`——见该 YAML 文件自己的头注释。不需要 phase 4 的 workspace 可以只发布到 v1，跳过这一
步；`RAGFLOW_GATEKEEPER_ID`（§3 下方）留空即可。

## 2. 步骤 B：铸造采集器自己的 service Handle

> P-B1 起同一件事可以在控制台完成：工作区 owner 在"管理 → 工作区配置 → 访问"页选一个 service
> Principal（没有就先用"新建 service 凭证"建）、填能力名与有效期，`issue_service_handle` 返回一次性
> 显示的 Handle；签出的会话出现在"管理 → 集成 → 外部运行时"里，可在那里吊销。下面的 CLI 仍然可用
> （无浏览器的主机自动化场景）。

```bash
docker compose run --rm --no-deps -T kernel node dist/cli/bootstrap.js issue-service-handle \
  --workspace <WORKSPACE_ID> --name host-inventory \
  --scope register_source,submit_observations,observe_operation \
  > /tmp/issue-service-handle.out
cat /tmp/issue-service-handle.out
```

`observe_operation`（S3.4）：本采集器 phase 4 调用 RAGFlow 门的 `kb.list`/`kb.documents` 走这个
capability，不走 `request_action`——两个 Operation 都是 `mode: observe`，没有 ActionRequest/审批
流程（`request-action-handler.ts` 的 `observeOperationHandler` 自己的注释）。不需要 phase 4 的
workspace 也可以把这个 scope 一起铸进去——`observe_operation` 在 handle 通道不按
`resources.gatekeeper` 收窄（S2.4 已知缺口，见该 handler 自己的注释），持有它但从不调用没有额外
风险。

输出的最后一行是 Handle token（**只显示这一次**——`cli/bootstrap.ts`'s own doc comment）。取出这
一行写进采集器的密钥文件：

```bash
tail -n 1 /tmp/issue-service-handle.out > "${NEXTTIME_DATA}/secrets/collector-host-inventory.token"
chmod 640 "${NEXTTIME_DATA}/secrets/collector-host-inventory.token"
rm -f /tmp/issue-service-handle.out
```

默认有效期一年（`--ttl-days` 可覆盖）；到期前用 `docs/runbooks/key-rotation.md` 的思路重新跑一遍
本步骤——`issue-service-handle` 对同一个 `--name` 是幂等的（复用同一个 `service` Principal，只铸造
新的 Session/Handle），旧 Handle 在其 `exp` 之前仍然有效，不会因为铸造新的而失效。

## 3. 步骤 C：起服务

**S3.4（可选）**：需要 phase 4 时，在起服务之前把 RAGFlow 门自己的 Gatekeeper Object id 写进
`.env`（`docs/runbooks/host-gatekeepers.md` 有取得这个 id 的步骤——`create_connection`/
`request_connection` 的返回值，或 `find_operations`/`search` 按 `objectType: "Gatekeeper"` 查）：

```bash
echo 'RAGFLOW_GATEKEEPER_ID=<ragflow-gatekeeper-object-id>' >> .env
```

留空（默认）就是不起 phase 4——`docker-compose.yml` 里 `RAGFLOW_GATEKEEPER_ID: "${RAGFLOW_GATEKEEPER_ID:-}"`
留空会被 `config.ts` 当作未设置。

```bash
docker compose up -d docker-socket-proxy-collector collector-host-inventory
docker compose ps docker-socket-proxy-collector collector-host-inventory
```

`docker-socket-proxy-collector` 的 healthcheck 通过后 `collector-host-inventory` 才会启动
（`depends_on: {condition: service_healthy}`，`docker-compose.yml`）。这个代理只放行采集器自己会发的六种只读请求
（遗留 1281，规则在 `deploy/docker-proxy-collector/haproxy.cfg.template`），核对和 403 怎么看与 docker 门的一样，见
`host-gatekeepers.md` 「docker 门前面的代理」。首次运行按
`HOST_INVENTORY_INTERVAL_MS`（默认 15 分钟）循环；要立即触发一次并看到退出码：

```bash
docker compose run --rm --no-deps collector-host-inventory node dist/index.js --once
```

## 4. 验证

### 4.1 容器自身日志（一行 JSON 摘要）

```bash
docker compose logs --tail 20 collector-host-inventory
```
期望看到一行 `"message":"run complete"`，附带 `objectsUpserted`/`factsAsserted`/
`factsSuperseded` 的非零计数（第一次运行）；`factsInvalidated`（S5.2）是本轮观察窗口退休的 Fact 数——
第一次运行为 0，之后每轮等于上一轮以来消失的容器 / 镜像 / 卷 / 网络等对象所带的边数（见 §4.6）。

### 4.2 图里能看到 `Container runs_on Host`（S3.3 验收原句）

```bash
# 1. 找到某个 Container Object 的 id（search 是 handle 通道能力，用任一持有它的 Handle 或走 explain
#    起点更直接——这里用 owner 的 human key 走 search，观察类能力对任何角色都开放）
curl -s https://<host>:8443/api/cap/search \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"objectType":"Container"}'
# {"ok":true,"result":{"items":[{"id":"<container-object-id>","objectType":"Container",...}]}}

# 2. traverse 一跳，确认 runs_on 边指向一个 Host —— 注意 traverse 的 paramsSchema 没有 direction
#    字段（packages/shared/src/capabilities.ts 的 traverse 条目，.strict()）：永远两个方向都找，
#    从返回的 edges[].sourceObjectId/targetObjectId 自己判断谁是起点谁是终点即可。
curl -s https://<host>:8443/api/cap/traverse \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"fromId":"<container-object-id>","linkType":"runs_on","depth":1}'
# {"ok":true,"result":{"nodes":["<host-object-id>"],"edges":[{"linkId":"<fact-id>","linkType":"runs_on","sourceObjectId":"<container-object-id>","targetObjectId":"<host-object-id>","depth":1}]}}
```

### 4.3 `explain` 溯源到这个采集器的 Source

```bash
curl -s https://<host>:8443/api/cap/explain \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"nodeId":"<fact-id-from-the-traverse-edge-above>"}'
```
期望 `result.activity.observations[]` 至少一条，其 `source.kind` 为
`host-inventory-collector`、`source.visibility` 为 `workspace`——这正是本采集器 `register_source`
时用 `visibility: 'workspace'` 的原因：写成 `private` 会让这条 `explain` 对 owner（一个不同于采集
器自己的 service Principal 的调用者）不可见，见 `application/gateway/ingest-handlers.ts` 自己的
模块注释。

### 4.4 幂等性（S3.3 验收：两遍无重复无 Conflict；改端口第三遍 supersede）

在测试环境已由 `packages/kernel/src/application/gateway/ingest-handlers.integration.test.ts`
（DB-gated，CI 的 Postgres service 上跑）覆盖同一场景；主机上等价验证：连续跑两次 `--once`，比较
`docker compose logs` 里两次 `run complete` 的 `factsAsserted`/`factsSuperseded`——第二次
`factsAsserted` 应为 0（`SqlGraphStore.assertFact` 对同源边总是走 supersede，不会有 `factsAsserted`
重新计数第一次已经断言过的边）。

### 4.5（S3.4，仅当配置了 `RAGFLOW_GATEKEEPER_ID`）图里能看到 `Document part_of KnowledgeBase`，`explain` 溯源到 ragflow 门

前提：RAGFlow 门本身已按 `docs/runbooks/host-gatekeepers.md` 接入并至少有一个 KnowledgeBase（否则
`kb.list` 返回空列表，phase 4 不产生任何 Observation——这不是错误，见 §5 已知限制）。

```bash
# 1. 找到某个 Document Object 的 id
curl -s https://<host>:8443/api/cap/search \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"objectType":"Document"}'
# {"ok":true,"result":{"items":[{"id":"<document-object-id>","objectType":"Document",...}]}}

# 2. traverse 一跳，确认 part_of 边指向一个 KnowledgeBase —— 同 §4.2 的提醒：traverse 的
#    paramsSchema 没有 direction 字段（.strict()），永远两个方向都找。
curl -s https://<host>:8443/api/cap/traverse \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"fromId":"<document-object-id>","linkType":"part_of","depth":1}'
# {"ok":true,"result":{"nodes":["<knowledgebase-object-id>"],"edges":[{"linkType":"part_of",...}]}}

# 3. 再从这个 KnowledgeBase traverse 一跳，确认 served_by 边指向 ragflow 门自己的 Gatekeeper Object
curl -s https://<host>:8443/api/cap/traverse \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"fromId":"<knowledgebase-object-id>","linkType":"served_by","depth":1}'
# {"ok":true,"result":{"nodes":["<ragflow-gatekeeper-object-id>"],"edges":[{"linkType":"served_by",...}]}}
# <ragflow-gatekeeper-object-id> 应等于 RAGFLOW_GATEKEEPER_ID 本身。

# 4. explain 溯源到本采集器的 Source（同 4.3，走 part_of 边而非 runs_on）
curl -s https://<host>:8443/api/cap/explain \
  -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d '{"nodeId":"<fact-id-from-the-part_of-edge-above>"}'
# 期望 result.activity.observations[] 里 source.kind 为 host-inventory-collector，
# 与 4.3 是同一个 Source——phase 4 与 phase 1-3 共用同一个 sourceId/activityId。
```

### 4.6（S5.2）新鲜度与缺席：消失的容器的边被退休，对象保留

每轮采集的最后一次 `submit_observations` 带 `window: {complete: true, objectTypes: [...]}`——"本轮是本
Source 对这些 ObjectType 的完整视图"。内核把同一 Source、以这些类型的对象为起点、本轮没再观察到的活跃
Fact 置 `invalidatedAt` / `invalidationReason = 'not_reobserved'`；Object 本身不删（身份仍存在），只是
`lastObservedAt` 不再前进。主机上等价验证（`scripts/accept_s3.sh` 的 `collector_freshness_step` 就是这三步）：

```bash
# 1. 起一个一次性容器，跑一次采集，找到它的 Container Object 与 runs_on Fact（search 按 properties 文本匹配，
#    properties.containerId 是完整容器 id）
docker compose --profile accept-s3 up -d accept-s3-ephemeral
docker compose run --rm --no-deps collector-host-inventory node dist/index.js --once
curl -s https://<host>:8443/api/cap/search -H "Authorization: Bearer ${OWNER_KEY}" -H 'content-type: application/json' \
  -d "{\"query\":\"$(docker compose --profile accept-s3 ps -q accept-s3-ephemeral)\",\"objectType\":\"Container\"}"
curl -s https://<host>:8443/api/cap/traverse ... -d '{"fromId":"<ephemeral-object-id>","linkType":"runs_on","depth":1}'
# 2. 删掉它（rm，不是 stop——采集器连停止的容器也列出来），再采集一次
docker compose --profile accept-s3 rm -sf accept-s3-ephemeral
docker compose run --rm --no-deps collector-host-inventory node dist/index.js --once
# 期望 run complete 的 factsInvalidated >= 1
# 3. 同一个 traverse 不再返回 runs_on 边；explain 该 Fact：invalidatedAt 非空、invalidationReason = not_reobserved；
#    get_object 该 Container 仍 200
curl -s https://<host>:8443/api/cap/explain ... -d '{"nodeId":"<fact-id>"}'
```

仍存在的容器：连续两轮之间 `explain` 其 `runs_on` Fact 的 `result.fact.lastObservation.id` 会变（最近一次同源
确认），`observationId`（起源）不变。哪些类型进窗口：Host / Image / ComposeProject / Container / Volume /
Network / Endpoint 固定；Repository 只在配置了仓库路径时；SystemdService / Process 只在对应子采集没有
`skipped` 时——被跳过的数据源永远不会让它的 Fact 失效。RAGFlow 阶段单独声明 `KnowledgeBase` / `Document`。

**这不是 `kb.list`/`kb.documents` 唯一产生的 KnowledgeBase/Document 写入**——门自己每次
`observe_operation` 调用也会各自独立写一份低保真的 `{id}`-only KnowledgeBase/Document（经
`Gatekeeper` service Principal，见 `ontology/ops-assets-v2.yaml` 自己的头注释与
`gatekeepers/ragflow/README.md`）；上面 §4.5 验证的是本采集器自己那份带 `part_of`/`served_by` 边
的、身份更完整的一份，两者是预期共存的两个不同 Object，不会互相覆盖或去重。

## 5. 已知限制 / 已知偏离

- **进程树采集默认返回 `skipped: true`**：`collectors/host-inventory/src/process-tree.ts`'s own
  doc comment 有完整推理——本采集器的 compose 服务没有 `pid: host`（这会是一个本任务派发文字从未
  要求的、真实的额外特权，这个代码库里每一个加固过的服务都刻意避免这类越界授权），因此这个容器自己
  的 `/proc` 只能看到它自己的进程树，永远匹配不到 agent 运行时进程——这是当前默认部署形态下的**预期
  行为**，不是一个需要修的 bug。如果确实需要观察宿主机上其他容器的进程树，需要显式给
  `collector-host-inventory` 加 `pid: host`（未采用）——这是一处刻意的权限收紧决定，留给后续任务或
  运维评估。
- **`systemctl` 数据源可选**：省略 `/run/systemd:ro` 挂载（`docker-compose.yml` 里注释掉那一行）
  是受支持的配置——`systemd.ts` 检测不到该路径就跳过，不报错。
- **`Container` 之外的对象没有 `owned_by Owner` 边**：`ontology/ops-assets-v1.yaml` 自己的文件头
  已经写明——`Owner` 身份解析不在本采集器范围内，留给未来任务或人工/CLI 直接断言。
- **Repository 观察在交付的部署里是关闭的**（2026-10-02 复审 R-25，维护者决定 D-27）：
  `repository.ts` 只观察 `HOST_INVENTORY_REPOSITORY_PATHS` 里配置的路径，不会自动发现主机上的 git
  仓库；`docker-compose.yml` 既不把这个变量传给采集器、也不挂载任何仓库，所以标准主机上没有 Repository
  观察。代码保留、不接线；要启用须同时加 env 透传与只读挂载。无论启用与否，remote URL 在成为 Repository
  身份键之前都会脱敏：去掉 userinfo（`https://user:token@host/…`、scp 式 `token@host:path`）、查询串
  与片段（`sanitizeRemoteUrl`）；进程命令行里 URL 的 userinfo 也一律替换为 `***`（`redact.ts`）。
- **S3.4 phase 4 全读完才提交窗口（R-70）**：phase 4 带 S5.2 观察窗口提交，窗口的意思是"这就是本
  Source 眼里的全部 KnowledgeBase / Document"，没再观察到的 Fact 会被退休——所以"读不到"绝不能被当成
  "不存在"。`ragflow.ts` 对 `kb.list` 与每个 KnowledgeBase 的 `kb.documents` 按页翻到底（`page_size`
  100：RAGFlow 现行服务端对更大的值静默改成每页 10 条），读到空页、或读满 RAGFlow 自报的总数即止。
  任何一处没读完整都让整个 phase 4 本轮不提交任何东西、不提交窗口，已有 Fact 原样保留到下一轮读完整为止：
  RAGFlow 在 200 里回非零 `code`（例如 API key 轮换 / 过期）、响应形状不对、条目缺 id、翻页过程中总数变了
  （列表正在被改，偏移翻页可能漏项）、读到的去重条目数与自报总数不符、服务端不认 `page`、超过 1000 页。
- **S3.4 phase 4 非致命**：RAGFlow 门不可达/未接入/上面任何一种读取失败都只记一条 warning
  （`ragflow observation phase failed`，带原因）并跳过这一 phase，不会让整次采集运行失败（Docker 才是本
  采集器唯一的硬性数据源）。连续出现这条 warning 意味着 KnowledgeBase / Document 一直没有被重新确认——
  按原因修 RAGFlow 门或它的 key。
- **S3.4 phase 4 与门自己的 observe 写入是两条独立路径**：见 §4.5 末尾——本采集器不会、也不需要去
  重这两份 Object。

## 6. 回滚 / 停用

```bash
# 停止采集，不删除已写入图里的 Object/Fact（append-only，design §12）
docker compose stop collector-host-inventory docker-socket-proxy-collector

# 撤销采集器自己的 Handle（不影响它已经写入的历史 Fact，只阻止它继续调用）：
# 先找到 issue-service-handle 打印的 session id，再走 revoke —— 目前没有暴露 revoke_session 的
# capability（`revokeSession` 只在 kernel 内部调用），操作员路径是直接在数据库标记
# capability_handles.revoked_at（同 docs/runbooks/key-rotation.md 处理泄露密钥的既有做法），或
# 更简单地删除/失效 ${NEXTTIME_DATA}/secrets/collector-host-inventory.token 并重启容器（下一次
# 调用会 401，采集器只记录失败、不会异常退出重试风暴——见 index.ts 的循环模式）。
```
