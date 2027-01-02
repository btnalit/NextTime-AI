# 测试策略

对应任务：development-tasks.md § S3.10（"`docs/testing.md`：设计 §7.10 的测试分层与每层的运行命令"）。
设计依据：`docs/graph-ai-middle-platform-design.md` §7.10 "测试分层"（本文档末尾原文引用）与 §7.10
"六层单向依赖"表（domain / substrate / governance / application / adapters / interfaces）。

本文档只回答"每层怎么跑、CI 在哪一步跑、本地没有 Docker 时能跑什么"——不重复设计文档已经写好的分层
理由。

## 1. 目的

设计文档 §7.10 原文：

> **测试分层**：domain 用纯单元测试（转移表穷举）；substrate 与 governance 用内核 + Postgres 集成
> 测试；平台扩展与 gatekeeper 基类用契约测试（pi faux provider、fake 系统）；接口层用生成式一致性
> 校验；端到端用 Playwright 与三个验收脚本。每层的失败都能定位到一层。

下表把这五层映射到本仓库真实存在的命令、它们在 `.github/workflows/ci.yml` 三个 job（`quality` /
`test` / `guards`）里的落点，以及本机没有 Docker 时能跑到哪一层。

| 层 | 覆盖范围（本仓库的包/文件） | 命令 | CI job | 本机无 Docker 时 |
|---|---|---|---|---|
| ① domain 单元测试 | `packages/shared`（枚举、转移表、capability 注册表、Zod schema） | `pnpm --filter @nexttime/shared test` | `test` | 能跑，全部能跑 |
| ② substrate/governance 集成测试 | `packages/kernel`（`substrate/*`、`governance/*`、`application/*` 里 `describe.runIf(DATABASE_URL)` 的套件） | `bash scripts/test-db.sh` 起临时 Postgres → `DATABASE_URL=... pnpm --filter @nexttime/kernel test` | `test`（用 GitHub Actions 自带的 `postgres:` service container） | 纯单元部分能跑；DB-gated 套件被 `runIf` 跳过（不是失败），见 §5 |
| ③ 契约测试 | `packages/platform-extension`（`*.sdk.test.ts` 用真实 pi SDK）、`packages/gatekeeper-base` + `gatekeepers/{docker,ragflow}`（fake 系统/假 dockerode） | `pnpm --filter @nexttime/platform-extension test`、`pnpm --filter @nexttime/gatekeeper-base test`、`pnpm --filter <gatekeepers 包> test` | `test` | 能跑——这些测试用内存假桩/pi 的 SDK 内存态，不连真实 Docker 或真实门实例 |
| ④ 接口层一致性校验 | `packages/shared` 的 capability 注册表 → `docs/contracts/{capabilities,events}.json` 快照；`scripts/guards/vocabulary.mjs` 词表守卫 | `pnpm contract:check`、`node scripts/guards/vocabulary.mjs`（先 `node --test scripts/guards/vocabulary.test.mjs` 跑守卫自身的单测） | `quality` | 能跑（纯 Node 脚本，读编译产物，不需要 Docker） |
| ⑤ 端到端 | 三个主机验收脚本 `scripts/accept_s{1,2,3}.sh`；两个 S3.10 运维演练脚本 `scripts/drill-restore.sh`/`scripts/drill-add-gatekeeper.sh`（见 §4）；`packages/web` 的 Playwright（`pnpm --filter @nexttime/web e2e`） | 见 §4 | 验收脚本与演练**不在** CI（需要真实主机，staging 预演覆盖验收脚本）；Playwright 在 `e2e.yml` 的 `web-e2e`（必需检查） | 不能跑——都需要真实容器（入口容器、Worker 容器、门服务、真实 Postgres） |

`pnpm -r test`（`make test`；CI 的 `test` 检查跑同样的测试，分在 `test-kernel`（内核，两片，各有
自己的 Postgres）、`test-web`（控制台）与 `test-packages`（其余各包，另有一个 Postgres 跑重启目标的测试）里，这次改动需要的都成功才算过，见 §4b）一次性跑①②③层里每个包各自的 `vitest run`——②层的 DB 套件是否真的执行
取决于 `DATABASE_URL` 是否设置（见 §2、§5），不是这条命令本身区分层。

## 2. 前置条件

- Node 22 + pnpm（`packageManager` 字段钉死版本，`corepack pnpm ...` 或 CI 用的 `pnpm/setup`）。
- `pnpm install --frozen-lockfile`。
- ②层要跑真的 DB 套件、⑤层要跑主机验收/Playwright：需要 Docker（本机做本任务时没有 Docker，见
  `docs/development-tasks.md` §0.3；`scripts/test-db.sh` 检测不到 Docker 会打印提示并 exit 0，
  不会让整个 `make ci` 失败）。
- ④层的 `contract:check`/`contract:snapshot` 需要先 `pnpm --filter @nexttime/shared build`
  （两个 npm script 自己已经带了这一步，不需要手动先跑）。

## 3. 步骤：本地跑一遍完整分层

```bash
cd <CODE_DIR>
pnpm install --frozen-lockfile

# ① domain
pnpm --filter @nexttime/shared test

# ② substrate/governance —— 起一个临时 Postgres（幂等；无 Docker 时打印提示后 exit 0，不阻塞）
bash scripts/test-db.sh
# 上一步打印的连接串变量名是 TEST_DATABASE_URL（仅供人读），kernel 的 vitest 配置实际读的环境变量
# 是 DATABASE_URL —— 用同一个值导出这个名字（docs/testing.md §5 记录过这个容易踩的名字不对齐）：
export DATABASE_URL="postgres://nexttime:nexttime@127.0.0.1:55432/nexttime_test"
pnpm --filter @nexttime/kernel test
# 不需要单独跑一次 migrate——每个 DB-gated *.integration.test.ts 文件自己在 beforeAll 里调
# runMigrations（一个空库即可，migrate 是幂等的）。

# ③ 契约测试（pi 真实 SDK / fake 系统，不需要 Docker）
pnpm --filter @nexttime/platform-extension test
pnpm --filter @nexttime/gatekeeper-base test
pnpm --filter <gatekeepers/docker 或 gatekeepers/ragflow 的包名> test

# ④ 接口层一致性
node --test scripts/guards/vocabulary.test.mjs   # 守卫检测器自身的单测
node scripts/guards/vocabulary.mjs               # 词表守卫本身——读 packages/shared 的构建产物，
                                                  # 先跑一次 `pnpm --filter @nexttime/shared build`
pnpm contract:check                              # 快照 diff；注册表变了但没跟着跑 contract:snapshot
                                                  # 会在这一步报错并提示怎么修

# 其余每包共有的门槛（对应 Makefile 的 ci 目标）
pnpm -r lint
pnpm -r typecheck
pnpm -r build
pnpm depcruise
pnpm ci:guards        # kernel purity + pi 版本一致性 + membership-capabilities guard + 词表守卫
                       # + shell 脚本 LF/可执行位（gitleaks 与内网 IP 字面量守卫只在 CI guards job 跑，
                       # 见 .github/workflows/ci.yml，本地没有等价单条命令）
```

一次性跑到 `ci.yml` 三个 job 会跑的全部内容（不含 ⑤ 端到端：验收脚本与演练只在主机 / staging 预演跑，Playwright 在单独的 `e2e.yml` 里跑，`make ci` 不起它）：`make ci`
（`lint typecheck test build depcruise` + `pnpm ci:guards`）—— 但 `make ci` 不会自动起临时 Postgres，
先跑 §3 里的 `test-db.sh` + 导出 `DATABASE_URL` 再跑 `make ci`，否则②层的 DB 套件全部被跳过（见
§5，跳过不是失败，`make ci` 仍会显示绿）。

## 4. ⑤ 端到端：四个验收脚本与 Playwright

- `scripts/accept_s1.sh`、`scripts/accept_s2.sh`、`scripts/accept_s3.sh`、`scripts/accept_s4.sh`：见
  `docs/runbooks/accept-s1.md`、`docs/runbooks/host-accept-s2.md`、
  `docs/runbooks/host-accept-s3.md`、`docs/runbooks/host-accept-s4.md`——本文档不重复，只记录它们在
  测试分层里的位置：这四个脚本是 §7.10 五层里唯一验证"真实 Docker 容器 + 真实 pi 进程 + 真实门服务"
  这条链路端到端可用的一层，其余四层都用假桩/内存态/DB 集成测试替代了真实容器。`accept_s4.sh` 是唯一
  从不发聊天 Turn、不需要 LLM 的一个——它验证的是"每个已接入系统，走真实内核路径"这条独立于聊天的
  能力面。
- `scripts/drill-restore.sh`、`scripts/drill-add-gatekeeper.sh`：development-tasks.md § S3.10
  的交付物——不是"验证平台整体能跑"的验收脚本（那是上面四个 `accept_s*.sh` 的职责），而是把
  `docs/runbooks/backup-restore.md`/`docs/runbooks/add-gatekeeper.md` 两份**运维手册**本身的关键
  步骤自动化成可重复执行、PASS/FAIL 分明的脚本——S3.10 自己的验收句（"按「从备份恢复」手册在临时
  环境走一遍成功；按「新增接入包」手册接入一个 fake 系统成功"）落地成这两个脚本，而不是留在
  "人读手册、手动敲命令"的状态。见这两份 runbook 各自的"验证"一节。
- 云端会话里 `node scripts/local-stack.mjs up` 起和 `web-e2e` 同样的栈（跑的就是那个工作流的步骤），`… e2e <spec>` 在上面跑
  Playwright，`… cap` / `… sql` 调接口、读库，`node scripts/local-shot.mjs` 看页面；怎么用来验收自己的改动见
  `.claude/skills/verify/SKILL.md`。
- `packages/web` 的 Playwright（`pnpm --filter @nexttime/web e2e`）：已在 CI，`.github/workflows/e2e.yml`
  在 runner 里起一次性的 `AGENT_RUNTIME=fake` compose 栈跑全部 spec（分两半同时跑，各有一套栈），两半都过
  `web-e2e` 才过，它是合并的必需检查
  （没有改到它读的文件时经 `changes` job 跳过，见 §4b）。本地跑法与基线更新见 `docs/runbooks/web-console.md`
  "CI（Playwright）"与"UX 门槛基线"。`e2e/resilience/` 是最后跑的单独项目：在打开的页面底下重启内核
  （CI 给的 `E2E_RESTART_KERNEL_CMD`，本地不设就跳过），断言页面自行恢复或明说断开
  （`docs/test-coverage-gaps-2026-11-06.md` §5.4）。

## 4a. 功能与测试同步：capability matrix

`docs/contracts/capability-matrix.yaml` 给每个 capability 写明控制台入口与哪些 agent 拿到它当工具，
`scripts/guards/capability-matrix.mjs`（CI `quality`、`pnpm ci:guards`，先构建 shared）核对代码，
规则 M1–M6 与棘轮见该文件头注释和 `docs/test-coverage-gaps-2026-11-06.md` §5.1。新增 capability 的
PR 在同一提交里加一行；大面积改名后可 `node scripts/guards/capability-matrix.mjs --bootstrap` 重新生成，
保留已有理由，提交前读 diff。

写入口有没有 e2e 走到（M4）：非 observe 且有控制台入口的行写 `e2e: observed` 或
`e2e: "waived: <遗留编号>"`。每个 spec 从 `packages/web/e2e/lib/test.ts` 取 `test`（守卫
`scripts/guards/e2e-fixture.mjs`，规则 E1），它把页面发出的 capability 调用记进
`test-results/<test>/cap-calls.jsonl`。只有真实内核的应答才算数：`route.fulfill` 伪造的应答、
`routeWebSocket` 之后开的 socket 上的帧都记成 `via: "stub"`，不计入；在页面里执行的代码
（`evaluate`、`addInitScript` 等）不许调 `/api/cap`（规则 E2），要准备或核对状态从 Node 侧
`page.request` 调。两半都通过后，`web-e2e` 把两边的记录放在
一起跑 `node scripts/guards/capability-matrix.mjs --e2e-observed <目录>`，`observed` 的行没被
页面调通、或 `waived` 的行被调通了都失败。新写入口在同一 PR 里带 e2e 并写 `observed`；本地只跑部分
spec 时不要跑这一步。重新生成可用 `--bootstrap --e2e-observed <目录> --waive <遗留编号>`（目录取一次
完整 CI 运行的 `cap-calls-1`、`cap-calls-2` 产物，解到同一处）。`observed` 只说明有页面经控制台调通了这个写入口，不说明
是怎么点到的；交互必须落在用户看得见、读屏读得出名字的控件上，由定位器守卫（§5.2，下一段）管，
两者互补。应答 ok 就算调通，包括进了待审批的写（入口走到了，审批是另一条链路的事）；带环境门槛
`test.skip` 的 spec 在 CI 里没跑时，它调的入口会报 M4，要么让它在 CI 里跑，要么给那一行写豁免。

两条测试债棘轮——矩阵的 `ratchet:`（`console_unexplained`、`kernel_test_missing`、`e2e_waived`）和 e2e 定位基线 `scripts/guards/e2e-locators-baseline.json`
（§5.2，交互按角色 / 标签定位）——各自的守卫只核对同一提交里的代码。PR 上 CI `quality` 另跑
`scripts/guards/ratchet-shrinks.mjs --base HEAD^1`：两者都不能比 base 高（定位基线按调用文本跨文件
求和，改文件名不算上升）。base 是这次检出的 merge commit 的第一父提交，重跑时也是同一个，不受 base
分支之后的变化影响。确有理由上升（经审查的 `kernel_test: missing` 豁免）时，由审查者给 PR 加
`ratchet-raise` 标签并在 PR 里写明理由，再重跑 `quality`：标签在运行时从 API 读，重跑看得到事后加的
标签；上升会打印在日志里。

## 4b. PR 只跑用得到的检查

一个作业在 PR 上跑不跑，看这次改动碰没碰它读的文件。每个作业读什么写在 `.github/ci-inputs.json`，`scripts/ci-plan.mjs` 照它算，
结果和理由在 `changes` 作业的运行摘要里。`guards` 每次都跑；`quality` 只要改了文档以外的文件就跑；`test-kernel`、`test-web`、`test-packages`、
`redaction`、`docker-proxy` 和浏览器测试按清单跑，必过检查 `test`、`web-e2e` 汇总它们。
`docker-proxy` 用 compose 钉的那个代理镜像照各自的规则文件起四个 docker 代理，先对一个只记录请求的假接口发 `deploy/docker-proxy-*/requests.txt`
里的每一行，再对 runner 自己的 Docker 引擎只发该放行的那几种；本机有 Docker 时直接跑 `node scripts/check-docker-proxy-rules.mjs`，几秒钟。

- **跳过为什么安全**：在 PR 上，按清单跑的作业检出的仓库里只有清单列出的文件（`quality`、`guards` 检出整个仓库），别的文件它根本看不到，所以没改到清单里的文件，它的结果就和 main 上一样。
- **测试开始读一个新文件时**，CI 上会报找不到那个文件（ENOENT 或模块解析失败），把它加进清单里那个作业的 `reads`。改清单的 PR 会把全部作业跑一遍，风险级算 R3，要主机/CI 席位看。
- **目录遍历要自己留意**：遍历目录的测试少看到文件时不会报错。在包外面遍历目录的检查写成 `scripts/guards/` 的守卫，不写成包里的测试。
- **什么时候跑全套**：release PR、推到 main 和对着别的分支开的 PR（这两种只改文档时除外）、改了锁文件或根 `package.json`，以及脚本自己判断不了的时候。
  推到 main 和 release PR 检出整个仓库。main 上「只改文档」是和上一次跑绿的提交比，不是和前一个提交比：前一个提交的运行可能正好被这次推送取消了。
- **推送前想知道会跑什么**：`node scripts/ci-plan.mjs --diff origin/main`。

## 5. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `pnpm --filter @nexttime/kernel test` 全绿，但看起来只跑了几十个测试、很快就结束 | 没有设置 `DATABASE_URL`——所有 `describe.runIf(DATABASE_URL !== undefined)` 的 DB 集成套件被跳过（vitest 报 skipped，不是 failed，整体退出码仍是 0） | 这不是 bug，是设计（§7.10"每层的失败都能定位到一层"——②层就是需要真实 Postgres 才能验证的那一层）；要真的跑到它们，先 `bash scripts/test-db.sh` 再 `export DATABASE_URL=...` |
| `scripts/test-db.sh` 打印完连接串信息后，`DATABASE_URL` 还是没生效 | 脚本只是**打印**一行 `TEST_DATABASE_URL=...`（供人读），不会、也不能修改调用它的 shell 的环境——它在自己的子进程里跑 | 手动 `export DATABASE_URL="<脚本打印的那个值>"`（注意变量名不同：脚本打印的是 `TEST_DATABASE_URL`，kernel 的 vitest 配置实际读的是 `DATABASE_URL`） |
| 起了临时测试 DB 之后，`kernel` 的多个测试文件互相干扰（一个文件的 outbox consumer 吃了另一个文件的事件） | `packages/kernel/vitest.config.ts` 自己的注释已经记录：`DATABASE_URL` 设置时把 `fileParallelism` 关掉（串行跑测试文件），因为 DB-gated 套件共享同一个数据库、部分套件会起一整个内核（outbox dispatcher + FakeAgentRuntime）消费所有 workspace 的事件 | 不需要手动处理——这是 vitest 配置已经做好的行为；如果看到跨文件干扰，先确认没有绕过 `pnpm --filter @nexttime/kernel test` 自己去手写并行调用 vitest |
| `pnpm contract:check` 报 "drift" 但看不出改了什么 | `packages/shared/src/capabilities.ts`（或 `events.ts`）的注册表内容变了，但没有跟着重新生成 `docs/contracts/{capabilities,events}.json` 快照 | 跑 `pnpm contract:snapshot`，把新生成的 `docs/contracts/*.json` 一并提交进同一个 PR |
| `node scripts/guards/vocabulary.mjs` 报错说读不到某个模块 | 这个守卫读的是 `packages/shared` 的**编译产物**（`dist/`），不是源码——`quality` job 在它之前有一个独立的 `Build` 步骤 | 本地先跑 `pnpm --filter @nexttime/shared build`（或 `pnpm -r build`）再跑这条守卫 |
| CI 的 `test-packages` 里，某个包测试失败了，但日志里还看到其它几个包看起来"正常跑完" | 带 `--no-bail`（`.github/workflows/ci.yml` 自己的注释：pnpm 默认递归模式一个包失败就 kill 掉其它还在跑的包，曾经因此把 kernel 的 DB 集成套件的真实失败盖在了另一个不相关包的失败后面） | 找每个包各自的完整输出，不要只看第一条失败——job 的整体 pass/fail 不受这个 flag 影响，仍然是"任何一个包失败则整体失败" |
| `KERNEL_VALIDATE_RESULTS` 是什么、要不要手动设 | `packages/kernel/vitest.config.ts` 与 CI 的测试作业都已经把它设成 `1`——`dispatchCapability` 在这个值为 `1` 时会把每次 dispatch 的真实返回值过一遍该 capability 自己的 `resultSchema.safeParse`，不匹配抛内部契约错误（S3.7）。本地跑 `pnpm --filter @nexttime/kernel test` 已经自动带上；生产环境**不设**这个变量（零运行时开销） | 不需要手动设置；只有在本地不经过 `pnpm --filter` 直接调 `vitest` 时才需要自己加 |
| 想验证"真实 pi SDK 有没有变"，但没有环境跑 `*.sdk.test.ts` | 这两个文件（`entry.sdk.test.ts`/`worker.sdk.test.ts`）就是 `pnpm --filter @nexttime/platform-extension test` 的一部分，不需要额外环境——它们 import 真实 `@earendil-works/pi-coding-agent`/`@earendil-works/pi-ai`，在内存里跑，不需要 Docker | 见 `docs/runbooks/pi-upgrade.md` §5"兼容性测试清单"——同一套命令 `.github/workflows/pi-drift.yml` 每晚对 `@latest` 也跑一遍 |

## 6. 回滚 / 清理

- `scripts/test-db.sh` 起的临时容器名固定为 `nexttime-test-db`（`TEST_DB_CONTAINER_NAME` 可覆盖）：
  `docker rm -f nexttime-test-db` 清理；脚本本身在下次运行时也会先 `docker rm -f` 同名容器再重建，
  不需要手动清理就能重复跑。
- `docs/contracts/*.json` 快照、`.dependency-cruiser.cjs` 结果、`scripts/guards/*` 都是只读校验，
  没有产生需要回滚的持久状态。
