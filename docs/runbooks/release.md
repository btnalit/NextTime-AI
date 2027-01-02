# Runbook：release（版本发布：release-please 契约、主机跟随 tag、hotfix）

对应交付物：`.github/workflows/release-please.yml` + `release-please-config.json` +
`.release-please-manifest.json`（GitHub 自动化补全包的一部分，见
`docs/runbooks/automation.md`）。前置阅读：`docs/runbooks/host-checkout.md`（E3.1 代码检出脚本
`scripts/host-checkout.sh`）、`docs/runbooks/operations.md`（整体回滚顺序）。

## 1. 现状：单一根版本，release-please 全自动开 PR

本仓库是单体 pnpm workspace（`packages/*`/`gatekeepers/*`/`collectors/*` 共享一条版本线，不是
每个包独立发版）——`release-please-config.json` 只声明了一个包 `"."`（根目录，
`release-type: node`，即读写根 `package.json` 的 `version` 字段），`.release-please-manifest.json`
记录当前已发布版本（起始 `0.1.0`）。**不要**给某个 `packages/*` 单独发版或加自己的 `version`
字段——那是多包独立发版模式，本仓库没有采用。

流程：

1. 每次 push 到 `main`，`release-please.yml` 跑一次 `googleapis/release-please-action`。
2. 它扫描自上一个 tag 以来的所有 commit，按 conventional commits 前缀分类（`feat:` → Features，
   `fix:` → Bug Fixes，`feat!:`/`BREAKING CHANGE:` → 1.0.0 之前只升 minor（`release-please-config.json` 的 `bump-minor-pre-major`），之后触发 major——本仓库 commit 已经在用
   `feat/fix/docs/chore(scope): ...` 前缀，见 `git log`），据此算出下一个版本号，然后**开一个
   标题形如 `chore: release X.Y.Z` 的 PR**（没有就开，有就更新到最新累积状态——同一个 PR 会随着
   `main` 上新 commit 不断 force-push 更新，不会开出第二个）。这个 PR 本身改两处：根
   `package.json` 的 `version` 字段、`CHANGELOG.md`（新增一节）。
3. **合并这个 release PR 才是真正"切一个版本"的动作**：合并后 release-please 在合并产生的
   commit 上打 tag `vX.Y.Z`（`release-please-config.json` 里 `include-component-in-tag: false`
   ——单包 manifest，tag 不带包名前缀），并创建一个同名 GitHub Release，Release 说明取自
   `CHANGELOG.md` 对应那一节。
4. 平时不用管这个 PR——它会自己维护到最新状态。什么时候合并不是自动的，要有人决定"现在要不要切一个
   版本发出去"。**维护者 2026-11-07 定**：一个阶段做完整之后的大版本由协调者把控发版，不用等维护者批准。合并线程合入前跑 `node scripts/pr-gate.mjs release <PR>`，最后一行是 `RESULT ok` 才合。它检查的是：手写发版说明（升级须知、已知问题、回滚）在正文里，release PR 落后 main 为 0、CI 全绿，`pnpm audit` 与 pi 运行时锁文件（`deploy/worker-runtime/pi`）的 `npm audit` 都没有 high 及以上的通告（开放的 Dependabot 告警接口对线程返回 403，以这两项代查），STATUS 遗留表里没有标着「发版前必须关闭」的开放遗留（例如遗留 681，见 §3.150），以及 `docs/state/loop.json` 有 `release.freeze` 时，这一版冻结的前提任务都已合入、列出的遗留都已关闭（`docs/runbooks/dev-loop.md` §6；发版后的那次记录删掉它）。主机升级仍由维护者决定（第 6 条）。
5. **生产 apply 之前先预演（#488，v0.43.0 起）**：tag 出来后在 Actions → `staging` 手动 dispatch，`to` = 待应用的
   tag（走 `--pull`，验签发布镜像），在一次性 runner 上从上一个发布版升上去并跑 S3→S1→S2→S4；需要真实模型回归时勾
   `real_model`（`staging-real-model` environment，仅 main 触发，不设人工审批，见 `staging-rehearsal.md` §4）。步骤、成本上限与它复现不了的东西见
   `docs/runbooks/staging-rehearsal.md`。预演绿了再按 §3 上生产主机。
6. **主机升级按大版本攒着做（维护者 2026-11-06 定）**：发版不等于升主机，主机按大版本攒几版一次升（如 v0.50.0 → v0.63.0 一个窗口）。
   只有主机升级前那一次预演要求 `from` = 主机当前版本、`to` = 要升到的 tag，按主机实际要走的路径跑一遍；日常预演
   （功能 PR、发版后的例行预演）的 `from` 不限，取上一个发布版即可。这条是流程约定，CI 不强制检查。

## 2. 已知限制：release PR 不会自动触发 CI，合并前先手动踢一下

`release-please.yml` 用默认 `GITHUB_TOKEN`（没有引入新的 PAT/secret）。GitHub Actions 有一条
文档化的限制：**用 `GITHUB_TOKEN` 开出/更新的 PR，不会触发监听 `pull_request` 的其它
workflow**（防止递归触发）。后果：release-please 开的这个 release PR，`ci.yml`
（`guards`/`quality`/`test`，分支保护要求的三个必过检查）、`codeql.yml`、`pr-title.yml`
**都不会自动跑**——分支保护会一直显示"必过检查未运行"，PR 合不了。

**合并 release PR 前，要让 `pull_request` 事件真的触发一次。** 不推空 commit，也不把 PR 关了再开（`CLAUDE.md`「开发闭环」）。做法：

1. 正文先不动，等 release PR 落后 main 1 个提交（随便一个 docs PR 合入就会这样）。
   UTC 换日后的第一个 main 提交会让 release-please 要生成的正文里的日期变掉，它会重建这个分支（落后 0，CI 待人工批准），在它之前做的 update-branch 被覆盖（2026-12-19 遇到过）。所以换日后先等这次 release-please run 跑完、`branches/<分支名>` 的 head 不再变，再做第 2 步；正文没变的提交（test、docs）它只写「remained the same」，不动分支。
2. 调 REST 的 update-branch：`gh api -X PUT repos/<owner>/<repo>/pulls/<N>/update-branch -f expected_head_sha=<head>`。
   合并提交由维护者账号经 web-flow 推上去，不是 `GITHUB_TOKEN`，所以 `guards`/`quality`/`test` 会正常跑。
3. 新 head 以 `branches/<分支名>` 读到的为准（`pulls/<N>` 的 `head.sha` 可能晚几分钟），等它上面的检查全绿、落后 0。
4. 核对正文仍是 release-please 写的那份，再把手写说明 PATCH 进去，然后跑 `node scripts/pr-gate.mjs release <PR>`
   （它要查正文里的手写说明，所以必须在 PATCH 之后跑），最后一行是 `RESULT ok` 就马上合并。release-please 发现正文和它要生成的
   不同时会重写 PR，所以说明最后才写。
   PATCH 也让 `review-gate` 状态重算，约半分钟后从 `pending` 变成 `success`（`dev-loop.md` §3）；它设成必过检查之后，要等它变绿才合得进去。

发出的版本是新的回滚底线时（§5），合并线程在发版后的记录里给 `release.rollbackFloors` 加一条。

release PR 落后 0 而又需要 CI 时，没有正当的办法，告诉协调线程等下一个 main 提交。

**镜像签名碰上 Rekor 409 时（v0.65.0 遇到过）**：发布 run 的 `build-sign` 在 `cosign sign` 这一步报 `createLogEntryConflict`（409，透明日志里已有同样的条目），这是 Sigstore 那边的问题，与代码无关，镜像已经推上去了，只是没签上。先「Re-run failed jobs」一次；还失败的话，不要再重跑整个 release run，在 Actions 手动 dispatch `publish-images`（`tag` = 这个版本），它会重新构建、签名并扫描全部 12 个镜像；成功后再手动 dispatch 一次 `release-channel`，写出 `channel.json`。tag 和 GitHub Release 不受影响，不用重做。

## 3. 主机怎么跟随一个 release tag

**应用一个 release 的唯一入口（S9 D2）**：在检出根目录，跑**目标 tag 自己的** `apply-release.sh`

```
git fetch -q origin --tags
git show vX.Y.Z:scripts/apply-release.sh > /tmp/apply-release-vX.Y.Z.sh
sh /tmp/apply-release-vX.Y.Z.sh --prefetch vX.Y.Z  # 维护窗口之前：预拉并验签；终端只打印日志路径，日志 drills/prefetch-vX.Y.Z-<ts>.log 最后一行必须是 RESULT ok（见下）
sh /tmp/apply-release-vX.Y.Z.sh --pull vX.Y.Z      # 窗口内：用已预拉、已验签的发布镜像应用（没预拉完就拒绝；失败即停，不回退构建）；经 SSH 时后台运行（nohup / tmux）并 tail -f 日志，见下
sh /tmp/apply-release-vX.Y.Z.sh vX.Y.Z             # 仅显式需要时：源码构建（主机出网不可靠，不作为常规路径）
```

**维护窗口之前先预拉，是 `--pull` 的前置条件（遗留 137，#513 起）**：v0.43.0 的维护窗口里光拉 11 个镜像
就用了约 53 分钟，而主机出网是长期约束（维护者 2026-10-09：不再调优）。提前（比如前一天）把目标版本的镜像
拉好并验签：

    git fetch -q origin --tags
    git show vX.Y.Z:scripts/apply-release.sh > /tmp/apply-release-vX.Y.Z.sh
    sh /tmp/apply-release-vX.Y.Z.sh --prefetch vX.Y.Z    # 日志 drills/prefetch-vX.Y.Z-<ts>.log，最后一行必须是 RESULT ok

`--prefetch` 只跑目标 tag 自己的 `pull-images.sh --prefetch`：拉取 + 验签 12 个平台镜像（每个的
`org.opencontainers.image.revision` 必须等于 tag 的 commit），再补拉目标 compose 文件里钉 digest 的
第三方镜像、`docker/dockerfile:1.7` 和验收 fixture 的基础镜像（只补缺失的）。**不重打 tag、不切检出、
不碰在跑的栈和数据库**，随时可跑、可重跑（已在的跳过）。每次拉取限时（`PULL_ATTEMPT_TIMEOUT`，默认
7200 s）、失败重试两次，超时那次已下完的层留在本机、重试接着拉；`RESULT failed-at=prefetch` 时看同目录的
`-pull.log`：平台镜像拉取或验签失败会在那一个镜像上直接停下，第三方镜像、frontend 和 fixture 基础镜像拉不下来的则继续、列在最后；两种都重跑即可。

窗口内的 `--pull` 第一步（在备份、dump、切 tag 之前）离线核对镜像都已预拉：没有就
`FAIL not-prefetched`，主机上什么都没改，先补 `--prefetch` 再来。确实要在窗口内现拉（每个镜像最坏
3 × 2 h）时用 `--pull --allow-long-pull vX.Y.Z`，日志留 `STEP prefetch-check WARNING`。之后日志里每个镜像
一行 `present, not pulled again`，验签照做（每个镜像一次小请求，访问 GHCR 签名与 Sigstore，限时 600 s、重试两次——窗口内仍要联网的一步，遗留 141）；拉取或验签失败就在 `up` 之前停下（`FAIL images`，检出切回、
栈不动），**不再退回源码构建**——那条路要现场走 npm / apt，且验收的会是未签名的主机构建。`--pull` 应用后的
验收只认带发布标签的镜像（`ACCEPT_REQUIRE_RELEASE_IMAGES=1`）。
预拉的镜像在下一次 `prune-images.sh` 前一直占盘（每个版本约 2.8 GB）；若预拉了 vX.Y.Z 却先应用了更低版本
的 hotfix，`prune-images.sh --keep 2` 会把预拉的版本算作最新两个之一，上一版的回滚镜像可能因此被清掉，
这种情况先删掉预拉的镜像或用 `--keep 3`。

为什么不直接 `sh scripts/apply-release.sh`：检出目录此时还停在**正在运行的旧版本**上，
`scripts/apply-release.sh` 是旧 tag 的副本——它切到新 tag 后仍按旧流程往下走，新版本加进流程的步骤
它一概不会做。R-03 起的第一次应用就是这样：旧副本没有"派生 internal-plane 凭证"这一步
（`scripts/derive-internal-tokens.sh`），迁移的 `docker compose run` 因新 compose 文件引用的
`secrets/internal-*-to-*.token` 不存在而失败，停在 `FAIL migrate`（`up` 之前，在跑的栈不受影响）。
用 `git show` 取出目标 tag 的副本，流程永远属于被应用的那个版本。

上生产主机之前，先按 §1 第 5 步在 Actions → `staging` 对同一个 tag 跑一次预演，绿了再动主机。

跨越的每个版本在下面 §3.1 起各有一小节；标明"维护窗口前"的核对（如 §3.13）和 `--prefetch` 同时做，结论记 `docs/private/`，有需要主人确认的先确认再进窗口。一次跨多个版本的窗口按 §3.23 的总清单走；v0.46.0 → v0.49.0 按 §3.27（v0.47.0、v0.48.0 不单独上主机）。

**本节命令的执行方式**：所有命令都在主机检出目录下执行。SQL 一律经
`docker compose exec -T postgres psql -U nexttime -d nexttime -v ON_ERROR_STOP=1` 交给 psql，并包在
`begin transaction read only; … rollback;` 里。经 SSH 执行时：
- 带 SQL 或脚本的命令，把 heredoc 通过管道交给 ssh，stdin 就是 SQL，不要加 `</dev/null`：
  `ssh <主机别名> 'cd <检出目录> && docker compose exec -T postgres psql -U nexttime -d nexttime -v ON_ERROR_STOP=1' <<'SQL'`，然后是 SQL 正文，最后一行 `SQL`；
- 不需要输入的命令（`docker ps`、`docker compose logs`、`docker inspect`、`stat`）用 `ssh -n`，或在命令末尾加 `</dev/null`，
  否则 ssh 会吃掉后面命令的 stdin。

标「**victor 手动**」的步骤要登录控制台，由维护者本人做，远程 CLI 会话不做、也不要索取管理员凭据；控制台路径写成
「分组 → 页面 → 按钮」，分组是侧栏的「使用 / 治理 / 平台」。

**执行会话被拦下时（遗留 231）**：远程 CLI 会话的某条主机命令被本地权限检查拦下时，停在这一步，等维护者在**该会话里**批准，
或由他自己加允许规则；不换个写法重新发起，也不自己加允许规则。下发窗口操作之前先把这一点告诉维护者，让他在场批准或提前加好规则。

经 SSH 时作为后台任务运行并跟日志（脚本先打印日志路径，`${NEXTTIME_DATA}/drills/apply-<tag>-<ts>.log`）：每步一行
`STEP …`，致命步骤打印 `FAIL <step>` 并以非 0 退出。最后一行是 `RESULT ok`、`RESULT failed-at=<step>`、`RESULT acceptance-failures=<n>`
或 `RESULT degraded=<step>[,<step>…]`，两者都有时是 `RESULT acceptance-failures=<n> degraded=…`（v0.48.0 起有 degraded，§3.26）。
**退出码 0 不等于成功，看最后一行 RESULT**：只有 `failed-at` 退出 1，`acceptance-failures` 与 `degraded` 都退出 0；只有 `RESULT ok`
表示没有剩下要做的事。远程 CLI 会话同样按 RESULT 行判断，不按退出码。`degraded` 表示新版本已在运行，但某个不致命的步骤没做完：
按 apply 日志里对应 `STEP <step> …` 行打印的命令补做（§3.26 的表），补做结果记 `docs/private/`。
它按顺序做完本节下面分散描述的全部手续：备份新鲜度 → 发版前 dump（`backups/pre-upgrade/`）→ 切 tag →
派生 internal-plane 凭证（新 tag 自己的 `scripts/derive-internal-tokens.sh`，只写
`secrets/internal-*-to-*.token`，R-03）→ 拉取或构建镜像 → 迁移 dry-run 与应用 → `up -d` → S3 → S1 → S2 →
S4 → `BACKUP_NOW` → 只留 3 份发版前 dump → 镜像保留（`scripts/prune-images.sh --keep 2 --yes`：本项目镜像只留
最近两个发布版本，任何容器在用的、带 `latest` 的、`activeRuntimeImage` 及其回滚目标一律保留；别的项目的镜像、
没有本项目标签的悬空镜像和构建缓存不碰；`STEP images-retention` 行给出删了多少；单独跑默认只演练）→
清理过期的 ephemeral 工作区 → 观察记录压缩（遗留 103，见本节"观察记录压缩"段）。dump / 切 tag / 派生 / 镜像 /
迁移任一步失败都在 `up` 之前停下，在跑的栈不受影响；切 tag 之前记下原来的 ref（`STEP checkout-from`），
切 tag 之后、`up` 之前的失败会把检出切回去（`STEP checkout restored to …`，切不回时打印要手动执行的
`git checkout`），让检出始终与在跑的栈一致；迁移失败时先列出已提交的迁移（每个文件一个事务，
`STEP migrate committed <module>/<version>`）和本次的发版前 dump（`STEP migrate rollback point`），
再按 §5 / §6 决定是修好重跑还是恢复 dump（R-71）。`up` 本身失败时检出留在新 tag 上（部分容器可能已是新版本），
按 §5 手动回滚，日志里的 `checkout-from` 就是上一版的位置；
验收失败只计数不中止（栈已在新版本上，读各套日志后按 §5 决定是否回滚）。主机差异只来自 `.env`。
第 3 步 `git fetch` 限时 300 s，失败而 tag 已在本地（预拉时 fetch 过）时继续，日志 `STEP checkout WARNING git fetch failed — … using it`。
下面各小节保留为每一步的背景与手动做法。

`scripts/host-checkout.sh`（`docs/runbooks/host-checkout.md` E3.1）默认把检出目录重置到
`origin/main`（`BRANCH` 环境变量默认 `main`）——这是"跟主线走"的日常部署模式,不是"锁定在某个
release"的模式。要让主机部署锁定在某个已发布的 tag（而不是 main 分支最新 commit），在
E3.1 之后手动切一次：

```
ssh <TARGET_HOST>
cd <CODE_DIR>
git fetch origin --tags
git checkout vX.Y.Z          # detached HEAD，明确落在这个 release
git rev-parse HEAD            # 确认 commit 对得上 GitHub Release 页面
```

接下来构建镜像：**`sh scripts/build-images.sh`**（2026-09-26 起的唯一构建入口）——它构建全部默认服务
**外加** `worker-runtime`（`build-only` profile，裸 `docker compose build` 从不重建它，所有入口 agent /
Worker 跑的 pi + platform-extension 会悄悄停在旧构建上），并从检出本身导出 `KERNEL_VERSION` /
`PI_VERSION` / `PLATFORM_EXTENSION_VERSION` / `BUILT_FROM`，镜像标签因此是真实版本而不是 `dev`；
运行时镜像另打 `nexttime-ai-worker-runtime:pi-<版本>` 供回滚。之后照常走 `docs/runbooks/operations.md`
的重启顺序（`docker compose up -d`）；运行层页的「pi 运行时」卡片随后显示还有几个常驻智能体在旧镜像上，
一键升级即可。

**拉取发布镜像（S9 D1，代替上面的构建）**：发版时 `release-please.yml` 的 `publish-images` job 把十二个
平台镜像推到 GHCR（`ghcr.io/<owner>/nexttime-ai-<service>:vX.Y.Z`，带 SBOM / provenance 与 cosign keyless
签名；历史版本可在 Actions 手动跑 `publish-images` 补发）。检出切到同一个 tag 后：

```
sh scripts/pull-images.sh vX.Y.Z       # 拉取 → 验签（精确匹配：本仓库 main 上的 publish-images.yml，且由本仓库 main 上的运行签出）→ 重打成 compose 的本地名
docker compose up -d --no-build
```

验签用钉 digest 的 cosign 容器跑，主机不需要装任何东西。包是公开的（从公开仓库的工作流发布、继承仓库可见性，
2026-10-02 核实匿名可拉），主机不需要任何 registry 凭证；若以后改成私有，先 `docker login ghcr.io`（read:packages
令牌，放主机 `secrets/`，不进仓库），验签会在匿名失败后带上 docker 配置重试。重打 tag 之后 compose、worker-supervisor 白名单、`activeRuntimeImage`、
「pi 运行时」卡片看到的名字与标签和源码构建完全一样。`.env` 里 `EXPLORER_BUILD=1` 的主机：发布的 caddy
不含 Explorer bundle，caddy 仍用 `sh scripts/build-images.sh caddy` 构建。验收不在主机上源码构建任何平台镜像（遗留 137）：S3 的采集器、S2 的两个门（与 `gate-host` 同一个
gatekeeper-base 镜像）都直接用本次装上的镜像，发布镜像的 revision 必须等于检出 commit。三个裸 fixture
（accept-s2 sshd / openapi / mcp）和 fake-llm 仍在主机构建：基础镜像 + COPY，sshd 另有一层
`apk add openssh-server`。基础镜像和构建缓存都在时不出网；新主机或清过构建缓存后，sshd 那层要访问
Alpine 源——这是验收仍剩的出网点（遗留 139）。拉取或验签失败时 `apply-release.sh --pull` 在 `up` 之前停下，
不退回构建；查明原因（多半是出网）后重跑 `--prefetch` 再应用。

下次要跟回 `main` 的最新提交，重新跑一次
`scripts/host-checkout.sh`（它会把 detached HEAD 状态覆盖掉，重新 fetch + reset 到
`origin/main`）即可，无需额外清理。

**备份三件事（收尾波次 C10，2026-10-01 起每次应用都做）**：
1. 切 tag **之前**先跑 `sh scripts/check-backup-freshness.sh`——验证上次应用以来每晚备份一直在跑
   （`backup` 服务在、`last-success` 不超过 26 小时、它指向的 dump 还在）。必须先于本次的发版前 dump /
   `BACKUP_NOW`，否则 `last-success` 总是新的，什么也证明不了。FAIL 先看 `docker compose logs backup`。
2. 发版前 dump 只放 `${NEXTTIME_DATA}/backups/pre-upgrade/`（绝不进 `backups/db/`，见
   `backup-restore.md`），应用通过后只保留最新 3 份（维护者 2026-10-01）。文件名按它**实际**
   捕获的版本命名，即 `nexttime-pre-<目标 tag>-from-<当前运行版本>-<ts>.dump`。如果检出已经停在
   目标 tag 上（上一次应用在切 tag 之后失败、这次是重跑），这份 dump 已经不是回退点，改名为
   `nexttime-rerun-<tag>-<ts>.dump`，单独只留 1 份，不会把真正的发版前 dump 挤出 3 份窗口
   （2026-10-02 复审 L9-7）。回退时要选 `from-` 写着回退目标版本的那一份。
3. 验收通过后 `docker compose run --rm -e BACKUP_NOW=1 backup`，确认新 dump 留在 `backups/db/` 里没被轮换删掉。

**观察记录压缩（遗留 103，维护者 2026-10-04 决定：年龄闸 30 天，带 payload 的观察永不压缩）**：
`BACKUP_NOW` 成功之后（那份 dump 就是恢复点；`BACKUP_NOW` 失败时这一步跳过，打印
`STEP observations-compaction skipped …`），并且放在清理过期工作区之后，`apply-release.sh` 跑
`docker compose run --rm --no-deps -T kernel node dist/cli/compact-observations.js --yes`，完整输出写进
`${NEXTTIME_DATA}/drills/apply-<tag>-<ts>-compaction.log`，日志里一行
`STEP observations-compaction exit=<rc> compact-observations: ok deleted=<n> of older=<m> rows=<r> workspaces=<w> batches=<b> log=…`。
失败只记录、不中止发版。一行观察只有同时满足下面全部条件才会被删：没有任何 Fact 的 `observation_id` /
`last_observation_id` 指向它（不论 Fact 状态）；不是它所属 Source 最新的一行；不是它所在
`(workspace, activity, source)` 剩下的最后一行；`content = '{}'`（采集标记——门观察、任务结果带 payload，
永不删）；早于 30 天。所以 Fact 的起源、私有 Source 带来的 Fact 可见性、Source 新鲜度 / 静默检测、观察窗口、
`explain` 与 PROV 导出读到的结果都不变。按每 Source、每 1 万行一个短事务分批删，用 core 0039 的索引；
每次 `--yes` 写一条平台审计 `cli.observations_compacted`（参数 + 各工作区计数；无操作者时按 core 0040
记为未署名的主机运维动作）。手动跑：不带 `--yes` 就是演练（dry run），按类别打印各工作区的计数，什么都不删；
可加 `--older-than-days <n>`、`--workspace <id>`、`--batch-size <n>`、`--actor <login>`。

> §3.1–§3.132（0.63.0 及之前的版本）在 `../archive/release-host-steps-3.1-3.132.md`，§3.133–§3.220（0.64.0 到 0.70.1）在 `../archive/release-host-steps-3.133-3.220.md`，§3.221–§3.267（0.71.0 到 0.74.0）在 `../archive/release-host-steps-3.221-3.267.md`，按节号查（前两份 2026-11-27、第三份 2026-12-23 移出，原文未改）。这里不留空标题：主机已在 v0.74.0，`host-upgrade-brief` 只列目标 tag 有、主机版本没有的标题，用不到它们。从 §3.268 起写在这一行下面。

### 3.268 早期工作区的平台元本体在内核启动时自动补齐（遗留 530、304，无迁移，v0.75.0）

> 主机步骤：窗口前、应用后；维护者本人：否

- **变了什么**：内核启动时，给缺少平台声明的工作区发布平台元本体的下一版（只增不减）。早期工作区因此有了 `observed`，门的观察不再记成 `undeclared_link_type`，I-S5-1 会降下来。对平台元本体提草稿或发布草稿改为 409 `ontology_family_reserved`。
- **窗口前**：记下 I-S5-1 的数值。
- **应用后**（只读）：
  1. 看哪些工作区补了什么：
     ```sql
     select w.name, a.payload ->> 'version' as version, a.payload -> 'added' as added, a.created_at
       from audit_records a join workspaces w on w.id = a.workspace_id
      where a.action = 'ontology.platform_meta_published' order by a.created_at;
     ```
     内核日志里不应有 `platform ontology: workspace not updated` 或 `platform ontology: update not run`。
  2. 查还缺 `observed` 的工作区，预期 0 行。有结果时把日志里那一行的 `error` 报给维护者，该工作区先不切 `reject`：
     ```sql
     with heads as (
       select t.workspace_id, t.definition from ontology_versions t
        where t.status = 'published'
          and t.version = (select max(t2.version) from ontology_versions t2
                            where t2.workspace_id = t.workspace_id and t2.id = t.id
                              and t2.status = 'published')
     )
     select w.name, w.ontology_enforcement from workspaces w
      where exists (select 1 from heads h where h.workspace_id = w.id)
        and not exists (select 1 from heads h, jsonb_array_elements(h.definition -> 'linkTypes') e
                         where h.workspace_id = w.id and e ->> 'name' = 'observed');
     ```
  3. 看 I-S5-1 还剩哪些，结果里不应再有 `observed`：
     ```sql
     with heads as (
       select t.workspace_id, t.definition from ontology_versions t
        where t.status = 'published'
          and t.version = (select max(t2.version) from ontology_versions t2
                            where t2.workspace_id = t.workspace_id and t2.id = t.id
                              and t2.status = 'published')
     ), declared as (
       select h.workspace_id, e ->> 'name' as name, e ->> 'domain' as domain, e ->> 'range' as range
         from heads h, jsonb_array_elements(h.definition -> 'linkTypes') e
     )
     select w.name, w.ontology_enforcement, l.link_type, s.object_type as source,
            t.object_type as target, count(*) as links, max(l.recorded_at) as latest
       from links l
       join workspaces w on w.id = l.workspace_id
       join objects s on s.workspace_id = l.workspace_id and s.id = l.source_object_id
       join objects t on t.workspace_id = l.workspace_id and t.id = l.target_object_id
      where exists (select 1 from heads h where h.workspace_id = l.workspace_id)
        and l.recorded_at > (select min(applied_at) from schema_migrations
                              where module = 'core' and version = 25)
        and not exists (select 1 from declared d
                         where d.workspace_id = l.workspace_id and d.name = l.link_type
                           and d.domain in ('*', s.object_type)
                           and d.range in ('*', t.object_type))
      group by 1, 2, 3, 4, 5 order by links desc;
     ```
- **切 `reject` 的判据**（由维护者定）：升级后该工作区至少有过一次用门的对话和一个写回 Fact 的 Worker 任务，并且第 3 条的 `latest` 都早于升级时间。
- **回滚**：退回旧版本不用做别的。多出来的那一版留着，旧内核照常读。

### 3.269 恢复后的门记录核对分得清「已清工作区」和「真丢了」（遗留 1178，无迁移，v0.76.0）

> 主机步骤：窗口前、应用后；维护者本人：否

- **变了什么**：`scripts/restore-gate-check.sh` 多两类：`purged`（发起成员属于已清除的工作区，只计数）和 `unplaced`（库里和清除审计里都找不到发起成员，看 `stored=` 判断）。每行带 `stored=<时间>`。门的幂等记录从这一版起各自保留时间。
- **窗口前**（只读）：在旧检出上跑一次 `sudo sh scripts/restore-gate-check.sh`，记下汇总行。
- **应用后**（只读，对活库）：再跑一次 `sudo sh scripts/restore-gate-check.sh`，把汇总行记进报告。没有恢复过的库里 `unknown`、`contradicted` 应为 0，原来那一批应当落进 `purged` 或 `unplaced`；`unplaced` 的完整输出存进 `docs/private/` 作基线（报告里只写数），以后恢复逐行比对，只看多出来的。`unknown` 不是 0 时把那几行交给维护者，不要重新提请求。
- **回滚**：退回旧版本不用做别的，幂等文件格式没变。旧门写第一次时会把所有记录的时间又改成当时，再升回来之后，那之前的记录时间只会偏晚。

### 3.270 同一个人几个对话同时发消息会排队（遗留 1180，迁移 core 0072，v0.77.0）

> 主机步骤：窗口前、应用后；维护者本人：否

- **变了什么**：Turn 多 `queued` 状态和 `activities.started_at` 列，加四个索引；升级时内核和 agent-host 一起换。迁移把旧 Turn 的 `started_at` 填成 `created_at`，别的旧数据不动。
- **窗口前**（只读）：看一眼 `activities` 的行数，记进报告：`select count(*) from activities where kind = 'agent_turn';`。回填和建索引随行数增长，60 万行约 4 秒；这几秒 `activities` 被锁住，还在跑的旧内核里对话会停顿一下，不会失败。
- **应用后**（只读）：
  - 索引都在：`select indexname from pg_indexes where indexname in ('activities_one_running_turn_per_agent_uidx','activities_one_open_turn_per_chat_uidx','activities_open_turns_idx','activities_turns_started_idx');`，应为 4 行。
  - 没有卡住的排队：`select status, count(*) from activities where kind = 'agent_turn' and status in ('running','queued') group by status;`，没人在用时应为空。
  - 验收里 `PASS several-chats-queued`、`several-chats-replies`、`several-chats-one-at-a-time`、`several-chats-reports` 四行都在；内核开着管理员智能体时还有 `admin-several-chats-*` 三行。
- **回滚**：只退代码。只有一种情况要收尾：回滚那一刻还在排队的对话，旧版本不会结束那一轮，那个对话会一直发不了消息。旧版本起来以后跑一次（它从不写 `queued`，不用停内核；没有在排队的就是 0 行）：

  ```sql
  update activities set status = 'interrupted', ended_at = now()
    where kind = 'agent_turn' and status = 'queued';
  ```

### 3.271 助手查流程时能看到步骤和参数，已有工作区要自己采用新提示词（遗留 1175，无迁移，v0.76.0）

> 主机步骤：无；维护者本人：否

- **以前**：入口智能体用 `find_procedures` 只拿得到流程的名称和描述，不知道它能不能生成目标，要照着做只能向用户要步骤。
- **现在**：每条结果带 `makesGoal`、步骤和参数 schema；疑似凭据显示成 `[redacted]`，一次回答合计最多 16,000 个字符，步骤放不下的整条不给并标 `stepsOmitted`。入口模板按这些字段决定从流程提目标，还是一步步照着做。没有新增能力、工具或授权。
- **升级影响**：升级后新建的工作区直接用新模板；已有的不自动变。工作区所有者在控制台「能力目录」打开入口定义，看差异、生成草稿，发布后生效。草稿会用模板替换掉工作区自己改过的提示词，改过的先看差异、在草稿里补回来。不采用也不会出错，只是提示词还说看不到步骤。
- **回滚**：代码回退不影响已发布的入口定义。已经发布了新提示词的工作区，回退后 `find_procedures` 不再返回这些字段，要用回旧说法，按上一个版本的内容再发布一版。

### 3.272 对话历史只往后加，升级后每个旧对话重写一次缓存（遗留 1191、1195，无迁移，v0.77.0）

> 主机步骤：无；维护者本人：否

- **变了什么**：入口智能体的实时状态和 Worker 的预算提醒写成会话里的消息，只写一次，不再挪动；成员能看的范围变化后，之前写的状态不再发给模型，按现在的权限重写一份。llm-proxy 对上游的错误回答多一行日志，只有状态码和错误分类。
- **升级影响**：旧对话直接能用，第一轮会重写一次缓存，之后稳定。
- **回滚**：只退代码，会话文件格式不变。只退代码期间，成员权限变小不会清掉旧对话里已写的状态，需要清掉就让该成员开新对话。

### 3.273 目标的计划可以写明最后交付哪份文本，已有工作区要自己采用新提示词（A3，迁移 goal 0026，v0.77.0）

> 主机步骤：无；维护者本人：否

- **变了什么**：计划和流程可以写 `deliverable`：某一步输出约定里的一个必填文本字段。平台在提出、修订、发布流程时检查；目标规划器漏写会被退回，换成别的字段算大修订，要请求人决定。迁移只放宽一个函数里的原因码名单，不动已有的行。
- **升级影响**：升级后新建的工作区直接用新模板；已有工作区的入口智能体要由所有者在控制台「能力目录」按新模板生成草稿、看过差异、发布后，才会主动写它，步骤和 §3.271 一样，两次改动可以一起采用。目标规划器由平台自己换成新模板，所有者自己发布过的规划器版本不动。
- **应用后**（只读）：验收里 `PASS s16-deliverable-refused`、`PASS s16-deliverable` 两行都在。
- **回滚**：只退代码，最早退到 v0.76.0；再往前的版本打不开带 `deliverable` 的目标。回退期间修订过的目标和存过新草稿的流程会丢掉这个声明，升回来后要重新写。

### 3.274 模型的上下文长度从供应商读取，默认到 600,000 token 才自动压缩（遗留 1193，无迁移，v0.77.0）

> 主机步骤：应用后；维护者本人：否

- **变了什么**：以前所有模型都按 128,000 算，对话到约 111,000 就压缩。现在每个模型的上下文长度和单次最多输出从供应商读取，读不到的由管理员填；对话到 600,000 或「上下文长度 − 预留」里较小的一个才压缩。
- **升级影响**：不做下面的步骤就和以前一样，不会出错。没有新的环境变量、卷和迁移。
- **应用后**（控制台，平台管理员）：
  1. 没设日成本上限的在用工作区先设上限：读回长度之后，长对话的单次调用会比以前大。供应商对长输入加价的，把压缩线填到加价的门槛以下，或在 `llm-providers.yaml` 写阶梯价（控制台填不了），否则费用会少记。
  2. 「模型与供应商」里对每个供应商点一次「测试调用」，打开详情核对每个模型的长度和来源；写着「默认值」的在「编辑」里填。
  3. 运行层页点「现在重建」。它只换还在旧镜像上的容器；升级后、第 2 步之前就聊过的，容器已经是新镜像，按钮不管用，等它闲置 30 分钟自动停，下一轮起来就用新值。之后入口容器日志里有 `check=compaction_lines result=ok models=<N>`，N 是启用的供应商下的模型总数；是 0 就说明容器启动时 `models.json` 还没重写过：在控制台随便保存一个供应商，再等容器重启一次。
- **回滚**：退代码之后要重写一次 `models.json`，再重建常驻智能体，顺序不能反；命令和核对在 `operations.md`「上下文长度与自动压缩」的最后一条。

### 3.275 经 docker 门读的日志每行带时间，升级后要采用新清单（遗留 1187，无迁移，v0.79.0）

> 主机步骤：应用后；维护者本人：是

- **变了什么**：`container.logs_tail` 的每一行都以 Docker 收到它的时间开头，多了可选参数 `since`（多久以前，或带时区的时间），只返回从那时起的行。只读范围不变。
- **升级影响**：这个 Operation 的定义变了。新的门起来后，已启用它的工作区调用 `container.logs_tail` 会被拒绝（409 `operation_definition_mismatch`），直到做完下面的步骤；其余六个 Operation 照常，新装的主机不用做。没有新的环境变量、卷和迁移。
- **应用后**（**victor 手动**，控制台）：
  1. 平台管理员：「平台 · 集成」打开 `gatekeeper-docker`，点「审阅并采用」。变化应当只有 `container.logs_tail` 一项。
  2. 每个启用了它的工作区，所有者到「系统与授权」打开这个系统，点「与门公告对齐」，再到「能力目录」发布打开的那一条修订。
  3. 核对：`gatekeeper-docker` 的详情里不再列出没对齐的工作区；让智能体读任意一个容器最近 1 小时的日志，每行以时间开头。
- **回滚**：只退代码。旧版本的门起来后同样只有 `container.logs_tail` 被拒绝，把上面几步反过来再做一遍。

### 3.276 目标先看一次自己的检查再动手，已启用的定时任务升级前要先看一遍（RS2，迁移 goal 0029，v0.80.0）

> 主机步骤：窗口前；维护者本人：是

- **变了什么**：目标自己的平台检查，在第一步之前先看一次。检查没写意图就按「期望变化」算，开工前已经成立，目标就停下等请求人。
- **升级前**（只读）：升级前发布的流程都没写意图。用这样的流程跑的定时任务，如果检查的是「服务正常」这类本来就成立的状态，升级后第一次到点就会停在第一步之前，那个目标没人处理，之后每次到点都会因重叠跳过。先列出来：

  ```bash
  docker compose exec -T postgres psql -U nexttime -d nexttime -v ON_ERROR_STOP=1 <<'SQL'
  begin transaction read only;
  select t.workspace_id, t.id as trigger_id, t.status, t.next_run_at, r.procedure_id, r.procedure_version, r.read_only,
         count(*) as checks_expecting_a_change
  from triggers t
  join trigger_revisions r on r.workspace_id = t.workspace_id and r.trigger_id = t.id and r.revision = t.revision
  join procedures p on p.workspace_id = r.workspace_id and p.id = r.procedure_id and p.version = r.procedure_version
  cross join lateral jsonb_path_query(p.steps, '$[*] ? (@.kind == "verify").check ? (@.kind == "observe_predicate" || @.kind == "fact_predicate")') c
  where t.status in ('active', 'paused') and coalesce(c ->> 'intent', 'change') <> 'hold'
  group by 1, 2, 3, 4, 5, 6, 7 order by t.next_run_at nulls last;
  rollback;
  SQL
  ```

  每一行看它检查的是不是本来就成立的状态：是的话，升级后由流程的作者把那条检查改成「要求保持」、发布新版本，再让定时任务改用新版本；改好之前可以先暂停这个定时任务。检查的是做完才会变的状态，不用动。结果里有工作区、定时任务和流程的 id，只记进 `docs/private/`，公开报告只写条数。还在等人确认的定时任务不在结果里：激活前看一眼它用的流程，检查的是不是本来就成立的状态。
- **升级影响**：已有工作区的入口智能体要由所有者按新模板生成草稿、看过差异、发布后，才会恰当地写意图，步骤和 §3.271 一样。不发布也能用，只是它提的只读目标更容易停在第一步之前。升级前已确认的目标照老规矩走完。
- **应用后**（只读）：验收里 `PASS s18-refused`、`PASS s18-held`、`PASS s18-restored` 三行都在。
- **回滚**：见 §6 goal 0029 一行，最早退到 v0.76.0。带「要求保持」的暂停目标等升回来再修订，或者取消。因为检查停在第一步之前的目标，回退期间别按「继续」：旧版本不看检查就直接开始步骤。

### 3.277 本机加的门写进叠加文件，改过 `docker-compose.yml` 的主机升级前要搬出来（遗留 1185，无迁移，v0.80.0）

> 主机步骤：窗口前；维护者本人：否

- **变了什么**：接入 SSH 系统的清单补上了命令策略，不用再在主机上构建镜像，也不用改入库的 `docker-compose.yml`；本机自己的服务写在 `<NEXTTIME_DATA>/config/docker-compose.override.yml`，检出目录里放一个同名链接（`add-gatekeeper.md` §4.1）。已经接好的系统不用重做。
- **升级前**，在检出目录看有没有改过入库的 compose 文件（只读）：

  ```bash
  git diff --stat -- docker-compose.yml && docker compose config --services | grep gatekeeper
  ```

  没有差异就不用做。有差异，而且里面是按旧写法加的门：按 `add-gatekeeper.md` §4.1 最后一条把那一段搬到叠加文件（`GATE_ID` 不变，还是同一个门实例），核对没有别的改动后把 `docker-compose.yml` 恢复原样，再跑一次上面的命令，门的服务名应当还在。不搬的话，检出新版本会被改过的文件挡住。
- **应用后**：本机的门在升级的 `up` 里一起换到新版本的 `nexttime-ai-gate-host` 镜像。已有的 ssh 门显示健康、每次读取却报 `command classifies as unclassified` 的，按 `add-gatekeeper.md` §12 补策略文件，并在服务块里设 `GATE_SSH_POLICY_FILE`，再跑一次清单的启动命令（只 `restart` 不会读新加的环境变量），不用重新登记或授权。
- **回滚**：只回退代码。叠加文件不在检出里，上一版的 compose 同样会读它，门留着。

### 3.278 docker 门和采集器前面的代理只放行它们自己会发的请求（遗留 1164、1281，无迁移，0.80.0 之后的下一版）

> 主机步骤：窗口前、应用后；维护者本人：否

- **变了什么**：`docker-socket-proxy-gate` 换成自己的规则文件（`deploy/docker-proxy-gate/haproxy.cfg.template`），按方法加完整路径只放行 docker 门会发的七种请求，其余一律 403。`docker-socket-proxy-collector` 同样（`deploy/docker-proxy-collector/`），放行主机盘点采集器会发的六种。门的操作、定义和改动名单都没变，不用「审阅并采用」，也不用改 `.env`。日常怎么核对、403 怎么看，在 `host-gatekeepers.md` 「docker 门前面的代理」。
- **升级前**（只读），在检出目录看这两个代理有没有被本机的叠加文件改过。带上服务名，只打印它们自己，别的服务展开后的环境变量不会出来：

  ```bash
  docker compose config docker-socket-proxy-gate docker-socket-proxy-collector
  ```

  该看到的：`environment` 里只有镜像的开关（`CONTAINERS`、`POST` 这些），`volumes` 只有 `/var/run/docker.sock` 一条，各在自己的一张网络上（`dockerapi-gate`、`dockerapi-collector`），没有 `ports`、`command`。多出来的是叠加文件加的，先停下来问。再记下 docker 门的健康和改动名单（控制台「平台 · 集成」）。
- **升级中**：第 6 步会重建这两个代理，门的请求中断不到一秒；采集器十五分钟采一轮，正好撞上的那一轮会记一行失败，下一轮自己恢复。检出里缺规则文件时 `up` 直接报错停下，不会带着旧规则往下走。
- **应用后**：`apply-release.sh` 第 7 步自己跑 `scripts/check-docker-proxies.sh`，日志里八行 `STEP docker-proxies PASS …`（两个代理各四行：`healthy`、`rules`、`probes … 403 403`、`log refused=0`）都在，带 §3.284 的版本是四个代理、十六行；有 `FAIL` 时结果是 `RESULT degraded=docker-proxies`，照那一行给的命令做。`probes` 末尾的 `403 403` 就是新规则在起作用：上一版这两处回的是 200 和 404。再看一眼控制台里门是健康的，改动名单和升级前一字不差（验收临时加的那一项跑完会去掉），让智能体列一次容器、读一次别的 compose 项目里某个容器的日志（平台自己的服务要先点名，§3.282）；`docker compose logs --tail 20 collector-host-inventory` 里最近一轮是 `run complete`。
- **回滚**：没有单独的开关，按 §5 退回上一版：旧的 compose 不挂规则文件，`up -d` 会把代理重建成镜像自带的规则。没有迁移，不设回滚底线。

### 3.279 接了 ssh 门的主机升级前先核对它的策略文件（遗留 1185，迁移 core 0074，0.80.0 之后的下一版）

> 主机步骤：窗口前、应用后；维护者本人：否

- **变了什么**：没写命令策略、或策略漏了操作的 ssh 门，不再显示「健康」，改为「配置不全」并列出被拒的操作；它们以前也用不了，只是没说。策略文件写错的，ssh 门不再启动，日志点名第几条规则的哪个字段。其他类型的门没有变化。
- **升级前**：没有接 ssh 门的不用做。有的，照 `add-gatekeeper.md` §4b 看一遍策略文件：`pattern` 不能写错或为空，`mode`、`blastRadius` 只能是认识的值，`autoApprovable` 只能是 `true` 或 `false`，不带引号。写错的先改好，不然升级后那个门起不来。
- **应用后**：`apply-release.sh` 的 `up` 不等门健康，不会为它报失败。自己看一眼门容器在不在跑、「平台 · 集成」里是不是「健康」。显示「配置不全」的，按 `add-gatekeeper.md` §12 补上规则再重启那个门，不用重新接入或授权。装过的能力包、应用过的管理员提案，用到这种门的，再核验会变成「核验未通过」，补好策略后重新核验即可。
- **回滚**：只回退代码，core 0074 多出来的列和约束留着无害。

### 3.280 能力清单没列「断言事实」的，报告里的事实不再写进图谱（遗留 1186，无迁移，0.80.0 之后的下一版）

> 主机步骤：窗口前；维护者本人：否

- **变了什么**：步骤或 Worker 定义写明了能力清单、清单里又没有 `assert_fact` 的，内核逐条拒收报告里的 `factsToAssert`，原因记在任务结果里。没写清单的不受影响。
- **升级前**：只读数一遍受影响的地方，拉镜像之前就能跑，两行数字都写进这次的升级说明：

  ```bash
  git show <目标 tag>:packages/kernel/src/application/task/fact-declaration.preflight.sql \
    | docker compose exec -T postgres psql -U nexttime -d nexttime -v ON_ERROR_STOP=1
  ```

  第一行是清单里没列它的已发布 Worker 版本数，和其中近 30 天经报告写过事实的（上界）；第二行是没结束的目标里这样的步骤数和目标数。要它继续记事实的 Worker，清单里加上 `assert_fact` 发一版新的；步骤则改计划。
- **升级后**：入口智能体的工具说明变长了约 100 token，每个旧对话断一次提示词缓存，和以往改工具说明一样。
- **回滚**：只回退代码。旧版本读得了新的拒收原因，只是恢复成照写不误。

### 3.281 升级前先跑一次只读的存量核对，升级会多改写一些认得出的旧副本（遗留 1016、1239、1269、1273，无迁移，0.80.0 之后的下一版）

> 主机步骤：窗口前、应用后；维护者本人：否

- **变了什么**：按值认凭据的规则补全，写进平台的文字和存下来的副本用同一份「从哪里开始」的定义；工具调用记录也按它遮。
- **升级前**：在检出目录用现在的版本跑一次只读运行，记下最后一行汇总，留作对照。这个版本还没有下面说的新一类。它会把全库读一遍，不写任何东西。

  ```bash
  docker compose run --rm --no-deps -T kernel node dist/cli/scrub-raw-secrets.js </dev/null | tail -n 1
  ```

- **应用后**：不用另跑，`STEP raw-secret-scrub` 那一行写着日志在哪。在里面找 `toolCallRecordIdentities`，大于 0 的按 `counted toolCallRecordIdentities …` 列出的行去看，里面仍有效的凭据要轮换；这一类不会被改写，以后每次运行都会再列出来，数字不变不是新的泄漏。
- **升级时**的存量清洗会多改写一些旧副本，改写是单向的；只计数的几类和「收尾未证明」的数可能变大，不是新的外露。
- **升级后**拒收和审批会变严：命中以后，本来自动通过的动作改为等人批，文字会被拒收，发布和批准要多确认一次，目标里取前一步输出的步骤会停下来。没人在场的定时任务受影响最大，升级后先看一遍它们。升级那一刻正在跑的 Worker，个别工具调用可能存成两行，只影响显示。
- **回滚**：只回退代码，新写的记录旧版本照样读得出。

### 3.282 平台自己服务的日志要平台管理员点名才读得到（遗留 1164，迁移 core 0076，0.80.0 之后的下一版）

> 主机步骤：窗口前、应用后；维护者本人：是

- **变了什么**：经 docker 门读平台自己 compose 项目里的容器日志，只给平台管理员在门实例上点了名的服务，升级后默认一个都不给。别的 compose 项目的日志、容器清单和详情不变，改动名单的规则和内容也不变。门的操作定义没变，不用「审阅并采用」。规则和被拒的写法在 `host-gatekeepers.md` §5「哪些平台服务的日志可以读」。迁移给门实例加两列，不回填。
- **升级前**：在控制台「平台 · 集成」记下 docker 门的改动名单。再看一眼有没有在用的流程、目标或定时任务读平台服务的日志（巡检、日志审查多半会读），它们在点名之前那几步会被拒；正在跑的先等它跑完。
- **应用后**，由平台管理员做：
  1. 核对：让智能体读一个平台服务（比如 `caddy`）的日志，应当被拒，回答说明要平台管理员点名；列容器、看详情照常；读别的项目的日志照常。改动名单和升级前一字不差。
  2. 点名：「平台 · 集成 → 门实例」打开 `gatekeeper-docker`，在「可以读日志的平台服务」勾上要给读的服务并保存。勾了的，启用这个门的每个工作区的成员都读得到，所以只勾旅程真要读的；原来写在提示词 `NO_LOGS` 里的不要勾。
  3. 再读一次：勾了的读得到，没勾的被拒。之后才发 `journey-prompt.sh logs LOG_PROJECT=<平台的项目>` 这类提示词。
- **控制台写着「这个门的版本还不按名单限制日志」**：门还是旧版本，这时平台服务的日志都读得到。重建 `gatekeeper-docker`，等一次心跳再看；仍不对按 `host-gatekeepers.md` §5 查。
- **回滚**：按 §5 整体退回上一版，平台服务的日志回到**都读得到**，要退先想清楚这一点。点过的名留在库里，再升上来还在。只退内核、门还是新的时，平台服务的日志一律读不到，别的照常。不设回滚底线：旧内核读写这张表都写明列名，带着这两列照常跑。

### 3.284 运行层的两个 docker 代理也只放行它们自己会发的请求（遗留 1281，无迁移，0.80.0 之后的下一版）

> 主机步骤：窗口前、应用后；维护者本人：否

- **变了什么**：`docker-socket-proxy`（worker-supervisor 起停智能体容器、agent-host 接上入口容器）和 `docker-socket-proxy-images`（worker-supervisor 读镜像清单）照 §3.278 的做法换成自己的规则文件（`deploy/docker-proxy-runtime/`、`deploy/docker-proxy-images/`），四个 docker 代理到这里都是一个样。对话、Worker、运行层页面的用法都没变，不用改 `.env`。日常核对和 403 怎么看，在 `host-gatekeepers.md` 「docker 门前面的代理」。
- **升级前**（只读），在检出目录看这两个代理有没有被本机的叠加文件改过，只打印它们自己：

  ```bash
  docker compose config docker-socket-proxy docker-socket-proxy-images
  ```

  该看到的：`environment` 里只有镜像的开关，`volumes` 只有 `/var/run/docker.sock` 一条，各在自己的一张网络上（`dockerapi`、`dockerapi-images`），没有 `ports`、`command`。多出来的是叠加文件加的，先停下来问。输出末尾的 `networks` 里，`<项目名>_` 开头的 `name` 是 compose 自己填的，不算；叠加文件自己给顶层 `networks` 写了 `name` 或 `external` 的才要问。
- **升级中**：第 6 步会重建这两个代理，连同 agent-host 和 worker-supervisor，正在跑的对话会断一次，和以前每次升级一样。
- **应用后**：`apply-release.sh` 第 7 步的 `STEP docker-proxies PASS …` 从八行变成十六行（四个代理各四行）；有 `FAIL` 时结果是 `RESULT degraded=docker-proxies`，照那一行给的命令做。要单独重建 `docker-socket-proxy` 时挑没人用的时候：约 11 秒起不了新容器，正在跑的那一轮会以「已中断」结束，正在跑的 Worker 不受影响。再确认三样：发一条消息能得到回答；发起一次 Worker 能跑完；「平台 · 运行层」看得到镜像清单。
- **回滚**：没有单独的开关，按 §5 退回上一版：旧的 compose 不挂规则文件，`up -d` 会把代理重建成镜像自带的规则。没有迁移，不设回滚底线。

## 4. Hotfix 流程

线上 tag 之后发现一个必须马上修的问题，不等下一次常规 release：

1. 从出问题的 tag 切分支：`git checkout -b hotfix/<描述> vX.Y.Z`。
2. 按正常流程改代码、写 `fix: ...`（或 `fix(scope): ...`）前缀的 commit，走 PR 流程合到
   `main`（`pr-title.yml` 会检查标题前缀；正常 PR 走 `ci.yml` 三个必过检查）。
3. 合并到 `main` 后，`release-please.yml` 会照常识别出这条 `fix:` commit，累进到下一个待发布
   PR 里（比如 `main` 上如果已经有其它未发布的改动，两者会算进同一个下一版本号，不会单独为
   hotfix 开一条独立的版本线——这符合"单一根版本"的前提：本仓库没有对旧版本分支做 backport 式
   维护）。
4. 需要**立刻**把这个修复发出去、不等其它未发布改动一起走：直接按 §1 步骤 3 合并当前的 release
   PR（release-please 已经把这条 `fix:` commit 算进去了），拿到新 tag 后按 §3 让主机跟上。
5. 如果 hotfix 紧急到等不了 release-please 走一轮 PR-合并的完整流程：先按 §3 直接把主机切到
   hotfix 分支的 commit 应急（`git checkout <hotfix分支的commit sha>`，跳过 tag），事后照常走
   §1-§3 补一个正式 release tag，再把主机切回那个 tag——不要长期让生产停留在一个没有 tag 的
   commit 上，`docs/runbooks/operations.md` 的回滚流程依赖"当前部署对应哪个已知 tag/commit"这个
   前提。

## 5. 回滚

- **回滚一次已经打了 tag 的发布**：不删 tag（tag 是历史记录，删了会打乱其它人已经 fetch 过的
  引用）。按 §3 把主机切到上一个已知良好的 tag。要不要在 `main` 上补一个 revert commit（会被
  release-please 算进下一个版本），看这次发布的问题是否需要在代码层面修正。
  从 v0.45.0 及之后的版本回滚到 v0.44.0 及更早时，回滚前同样排空 Worker（§3.17 回滚段）。
  回滚 worker-supervisor 到 #818（§3.73）之前的版本前，先终止所有带 `nexttime.egress-deny-all=true`
  标签的 Task 容器，否则旧 supervisor 会把它们的出网重新登记成不受限。
- **回滚底线**：出事时只回退代码，最早能退到哪一版。有的版本先只做到「读得懂」，之后的版本才开始存新内容，更早的版本读不了这些内容。
  这样的版本记在 `docs/state/loop.json` 的 `release.rollbackFloors`；一次升级越过几条时，只看最晚的那条，由升级简报（`host-upgrade-brief`）报出来。
  它不是必经的一站，主机可以直接升到目标版本，但进窗口前三个条件都要满足：
  1. 维护者知道并同意：出事时只退到底线那一版。
  2. 底线那一版的镜像已在主机上备好：用它自己的 `apply-release.sh --prefetch <底线>`。`prune-images.sh --keep 2` 按版本号留最新两个，
     主机上除底线和目标外还有比底线新的版本时，底线的镜像会被清掉，应用后要核对它还在。
  3. 演练过从目标版本退到底线：`from=<底线>`、`to=<目标>`、开着 `rollback_drill` 的绿 staging run，日志有 `STEP rollback-code ok`
     （这一步不通过只记 `NOTE`，run 照样是绿的，所以要看这一行）。它也让底线的内核读了一遍目标版本留下的目标，行尾列出计划里有哪些字段：
     底线 `what` 里属于目标计划的那几项要在里面（步骤的种类列在 `step kinds`）。流程和原因码不会出现在这一行，它们以当初那个「只读得懂」的 PR 的测试为准。
     该在而不在，说明目标版本的验收没有留下它：先给验收补一个场景再演练一次，补之前按「不能只回退代码」准备窗口。

  要退到底线之前，只能连同升级前的 dump 一起恢复，升级之后写入的数据会丢。应用后起始版本的镜像也可能已被清掉，要重新拉。
- **回滚一次还没合并的 release PR**（比如 CHANGELOG 分类算错了）：直接改这个 PR 里的
  `CHANGELOG.md`/`package.json` 内容手动修正后合并——release-please 不会覆盖人工改过的这个PR
  分支，下次跑会基于新的 manifest 状态继续。或者直接关闭该 PR，release-please 下次 push 到
  `main` 时会重新开一个。
- **配置本身出问题**（`release-please-config.json`/`.release-please-manifest.json` 写错，
  release-please 算出的版本号不对）：`.release-please-manifest.json` 是当前"已发布版本"的唯一
  事实来源，手工改这个文件对齐实际情况（比如已经手工打过某个 tag，但 manifest 没同步），下次
  push 后 release-please 会以此为准重新计算。

## 6. 迁移可逆性

对应 `docs/development-tasks.md` §"S5.8 交付与演示闭环"交付物 2。`docs/runbooks/operations.md`
§9 已经说过"迁移只增不减，回滚代码不会自动回滚 schema"——本节把这句话落成一张可核查的表，逐个
迁移文件回答同一个问题。

**定义**：一个迁移**可逆** = 回退这次发布时，只需要把**代码**切回 v(n-1)（`docs/runbooks/
release.md` §3 的 `git checkout` 方式），v(n-1) 的代码能在 v(n) 已经应用过这个迁移的 schema 上
继续正确运行，不需要连数据库也一起回滚。**不可逆** = 回退代码不够，必须额外用升级前的备份
`scripts/restore.sh --target-db nexttime --i-know`（`docs/runbooks/backup-restore.md`）把数据库
本身也还原回去。自 2026-10-02（复审 R-11）起，这条命令先把现库改名留作回退，再恢复到一个新建的
`nexttime`，并且全有或全无，所以跨版本回滚不会再留下新版本的对象；失败时自动回到原库。

判定方法：**读 SQL 本身，也读 v(n-1) 那个版本里实际调用它的代码**，而不是"这条 SQL 只做了 ADD
COLUMN/CREATE FUNCTION，所以肯定可逆"这种表面判断——同一句"只是新增"，如果新增的是一个
`CREATE OR REPLACE FUNCTION` 改变了返回行数、或一个新的写入点校验会拒绝旧代码本来会发出的写入，
结论可能完全相反。`scripts/drill-upgrade.sh` 的 PROBE 步骤（"checkout v(n-1) 代码、在 v(n) 的
schema 上跑它自己的 `accept_s1.sh`"）就是把这条判断从"读代码得出的推理"变成"跑出来的证据"的机制；
下表的"依据"列是这次读代码得到的推理，PROBE 的实测结果作为独立证据附在旁边。

**S9 D4 起的实测方式——CI 可逆性探针（不碰任何线上库）**：`drill-upgrade.sh` 的回滚阶段会用备份覆盖
活库，只适合维护窗口。`.github/workflows/reversibility-probe.yml` 在 CI 里回答同一个问题：把 v(n) 的迁移
应用到一个全新的 Postgres，再在它上面跑 v(n-1) 的 kernel 测试套件（kernel 是唯一直接访问数据库的服务）。
改动 `packages/kernel/migrations/**` 的 PR 自动对"最新发布的 tag"跑一次，合入前就知道回滚是否安全；
历史版本对用 Actions 里 `workflow_dispatch`（base = 旧 tag，head = 新 tag）补跑。它证明的是**空库上的
schema 兼容性**，不覆盖依赖生产数据的问题；v(n) 改了 v(n-1) 已经应用过的迁移文件会以校验和不一致失败，
这本身就是不可逆的信号。失败要分辨"真不兼容"与"旧测试断言了新迁移有意改变的约束"，结论写进下表。

**有意变更的声明（2026-10-08 起，合并 main 须全部检查为绿）**：旧测试断言了新迁移有意改变的约束时，不再靠 PR
评论解释红灯，而是在迁移所在的 PR 里给 `packages/kernel/migrations/reversibility-deltas.json` 加一条声明——
哪个迁移（`<module>/NNNN_name.sql`）、v(n-1) 里哪几个测试（文件 + 完整名）、v(n) 里替代它们断言新行为的测试、
指向下表那一行的理由——随迁移一起评审。`scripts/reversibility-triage.mjs` 用证据核对每条声明：v(n-1) 的套件仍然
整套跑（不跳过任何测试）；每个失败都必须被"本 PR 新增的迁移"的声明覆盖（改动已发布的迁移不激活任何声明——那本身就是不可逆）；被声明的测试必须真的失败（不失败 =
声明过期，要删）；每个替代测试必须是本 PR 新增或改名的（v(n-1) 的结果里不能有同名测试），并在 v(n) 里、同一个库上通过；被声明测试所在的文件必须被本 PR 改动过（证明旧断言确实被重新审视过）；报告必须对得上账——Vitest 自己数的失败数等于逐条列出的失败数，同名测试取最差结果，v(n-1) 的退出码与报告一致，至少通过一个测试、跳过不超过 5%（防止没设 `DATABASE_URL` 时整套集成测试被跳过而误判为绿）；测试文件级错误、未处理异常一律算失败。
v(n-1) 已经发布过的迁移的声明自动失效（下一个 tag 带上新测试之后，该条可以删）。没有被声明覆盖的失败仍然让
探针保持红色，按"真不兼容"处理。

> v0.10.1 到 v0.63.0 的迁移行在 `../archive/release-migration-reversibility-v0.10-v0.63.md`（2026-12-03 移出），v0.64.0 到 v0.70.1 的在 `../archive/release-migration-reversibility-v0.64-v0.70.md`（2026-12-05 移出；主机已在 v0.70.1），都是原文未改。以前引用「release.md §6」某个迁移行的地方（`reversibility-deltas.json` 的理由、其他文档），v0.70.1 及之前的去那两份按版本和迁移号查。下表从 v0.70.1 之后的下一版起。

| 版本 | 迁移 | 可逆？ | 依据 | 回退方式 |
|---|---|---|---|---|
| 0.70.1 之后的下一版 | core `0065_operation_insert_draft`（遗留 484）：`objects` 加 AFTER INSERT 触发器 `objects_operation_insert_draft`，新插入的 Operation 行只能是草稿（没有 `status` 或 JSON null 也算），其余拒绝；`insert … on conflict do update` 落到更新时不触发，更新仍归 core 0047 | 可逆 | 读了 v0.70.1 的写入：产品路径只经 `registerOperationDraftObject` 插草稿，`setOperationStatusObject` 的三处调用（发布、弃用、丢弃）都先读到那一行、不存在就报 `OperationNotFoundError`，所以落到更新；v0.70.1 的测试夹具在遗留 484 第 1 步（#1287，v0.70.0 起）已改成先插草稿再翻状态。CI 可逆性探针在本 PR 上对 v0.70.1 实测 | 只需回退代码。要撤 schema：`drop trigger objects_operation_insert_draft on objects; drop function objects_operation_insert_draft();`，再删 `schema_migrations` 里 core 65 那一行 |
| 0.70.1 之后的下一版 | llm-usage `0004_usage_refusal_models`（M1）：约束 `llm_usage_refusal` 允许的 `refusal_scope` 多一个 `workspace_allowed_models`，其余条件与 0003 相同；先以 `not valid` 重建，再在同一事务里校验 | 可逆 | 只放宽一个取值列表：上一版内核与 llm-proxy 从不写新取值，在新 schema 上照常插入；已有的行都满足更窄的旧列表。**不能只回滚内核**：上一版内核的用量 schema 不认 `refusalScope: 'workspace_allowed_models'`（`invalid_value`），会让这条记录重试最多一天后丢弃。llm-proxy 与内核同版回滚 | 默认保留 schema 与 refused 行，只回退代码（llm-proxy 与内核一起）。上一版的 `sessionRefusedOnly` 把这些行也算进「只被拒」。要撤 schema：停内核，一个事务里 `delete from llm_usage where refusal_scope = 'workspace_allowed_models'`，重建 0003 的 `llm_usage_refusal`，再删 `schema_migrations` 的 llm-usage 4（见 0004 文件头） |
| 0.70.1 之后的下一版 | task `0017_daily_cost_budget_kept_unlimited`（M2）：给每个还没有 `task.daily_cost_budget_usd` 行的工作区写一行 JSON `null`（不限），`updated_by` 为空；已有的行不动。出厂值同时从不限改为 $10 | 可逆 | 上一版的出厂值也是不限，它读这些行与读不到行结果相同；上一版不写 `budget` 字段、不读 `used` 与 `resetsAt` | 只需回退代码，保留这些行。要撤：停内核后 `delete from quotas where key = 'task.daily_cost_budget_usd' and value = 'null'::jsonb and updated_by is null`，再删 `schema_migrations` 里 task 17 那一行 |
| 0.70.1 之后的下一版 | linkage `0004_notifications`（CB7）：新表 `notifications`，带触发器函数 `notifications_guard`、三条 RLS 策略、三个索引 | 可逆 | 纯新增：上一版代码不读不写这张表；上一版的 `purge_workspace` 按 `workspace_id` 列动态找到它，删工作区时一并删除。CI 可逆性探针在本 PR 上对 v0.70.1 实测 | 只需回退代码，表留着。要撤 schema：`drop table notifications; drop function notifications_guard();`，再删 `schema_migrations` 里 linkage 4 那一行 |
| 0.70.1 之后的下一版 | goal `0021_triggers`（C-006 TR2）：新表 `triggers`、`trigger_revisions`、`trigger_runs`，三条 RLS 策略、五个索引（其中两个唯一），函数 `trigger_transition_allowed`、`trigger_revision_transition_allowed`、`triggers_guard`、`triggers_revision_in_force`、`trigger_revisions_guard`、`trigger_revisions_adopted` 和它们的触发器（两条为延迟到提交的约束触发器） | 可逆 | 纯新增：上一版代码不读不写这三张表；上一版的 `purge_workspace` 按 `workspace_id` 列动态找到它们、按外键排好顺序，删工作区时一并删除。CI 可逆性探针在本 PR 上对 v0.70.1 实测 | 只需回退代码，表留着。要撤 schema：先撤 goal 22 与 worker 15（下面几行），再 `drop table trigger_runs, trigger_revisions, triggers;` 并删上面六个函数，最后删 `schema_migrations` 里 goal 21 那一行 |
| 0.70.1 之后的下一版 | worker `0015_trigger_revision_targets`（C-006 TR2）：`trigger_revisions` 加到 `procedures`、`worker_definitions` 版本的两个外键和两个部分索引 | 可逆 | 只约束 goal 0021 的新表；只钉已发布的版本，worker 0003 只让应用角色删草稿，所以这两个键不会挡住任何删除。上一版不写这张表 | 只需回退代码。要撤 schema：`alter table trigger_revisions drop constraint trigger_revisions_procedure_fk, drop constraint trigger_revisions_worker_fk;`、删两个索引，再删 `schema_migrations` 里 worker 15 那一行 |
| 0.70.1 之后的下一版 | core `0066_audit_acting_through_trigger`（C-006 TR3）：约束 `audit_records_acting_through_check` 的取值多一个 `trigger`，以 `not valid` 重建 | 可逆 | 只放宽一个取值列表：上一版从不写 `trigger`，把这一列当文本读；v0.70.1 的控制台把不认识的取值原样显示 | 只需回退代码，定时任务写下的审计行留着。要撤 schema：以 `not valid` 重建 core 0054 的约束（不检查已有的行），再删 `schema_migrations` 里 core 66 那一行 |
| 0.70.1 之后的下一版 | goal `0022_goal_runs_from_trigger`（C-006 TR3）：`goal_runs` 加列 `trigger_id`（外键 `goal_runs_trigger_fk` 到 `triggers`）、`trigger_run_id`、`read_only`（默认 false），检查约束 `goal_runs_from_trigger`，索引 `goal_runs_by_trigger`、`triggers_due`，函数 `goal_runs_trigger_run_recorded`、`trigger_runs_goal_recorded` 和它们的约束触发器（延迟到提交） | 可逆 | 上一版不读这三列，插入取默认值，满足检查约束；两条约束触发器只在行里写了对方时才核对，上一版从不写。`trigger_run_id` 不建外键，删工作区时外键不成环，上一版的 `purge_workspace` 照常排出顺序。CI 可逆性探针在本 PR 上对 v0.70.1 实测 | 回滚前先关总开关、取消没结束的只读定时任务目标（上一版不读 `read_only`，见 §3.247）。然后只需回退代码，列和值留着。要撤 schema：删两条约束触发器和两个函数、`goal_runs_from_trigger` 与 `goal_runs_trigger_fk`、两个索引和三列，再删 `schema_migrations` 里 goal 22 那一行 |
| 0.70.1 之后的下一版 | linkage `0005_trigger_notifications`（C-006 TR3）：约束 `notifications_kind_subject` 多三种 kind（`trigger_auto_paused`、`trigger_run_skipped`、`trigger_run_failed`，对象类型都是 `trigger`） | 可逆 | 只放宽：上一版不写这三种；带 linkage 0004 的版本只列、只数它认识的种类，v0.70.1 不读通知 | 只需回退代码，行留着。要撤 schema：删这三种 kind 的行，再重建 linkage 0004 的约束，删 `schema_migrations` 里 linkage 5 那一行 |
| 0.70.1 之后的下一版 | goal `0023_reported_outcome`（C-006 TR3b）：重建检查约束 `goal_runs_outcome`（已完成的目标可以没有结果），新加检查约束 `goal_runs_reported`，函数 `goal_run_transition_allowed` 多一条 `running → completed`，替换函数 `goal_runs_status_guard`（goal 0019 的加两条核对）与 `plan_revisions_cited_precedents_guard`（goal 0018 的只认有结果的目标） | 可逆 | 上一版不写没有结果的已完成目标，也不走 `running → completed`，它写的行照旧满足放宽后的约束和守卫；守卫拒绝时的提示保留上一版测试匹配的原文。已汇报的行，上一版的每个读者都按「没有结果」跳过（统计、先例、通知本来就只取有结果的）。CI 可逆性探针在本 PR 上对上一版实测 | 先照 §3.247 关总开关、取消没结束的只读定时任务目标，再回退代码，约束和函数留着。要撤 schema（内核停着，且 `select count(*) from goal_runs where status = 'completed' and outcome is null` 为 0，否则保留 schema）：恢复 goal 0019 的 `goal_runs_status_guard`、goal 0018 的 `plan_revisions_cited_precedents_guard`、goal 0001 的 `goal_run_transition_allowed` 与 `goal_runs_outcome`，删 `goal_runs_reported`，再删 `schema_migrations` 里 goal 23 那一行 |
| 0.70.1 之后的下一版 | goal `0024_trigger_proposals`（C-006 TR3c）：唯一索引 `trigger_revisions_one_waiting`，替换 `trigger_revisions_guard`、`trigger_revisions_adopted`，新约束触发器 `trigger_revisions_turned_down`（延迟） | 可逆 | 上一版不写提议，它写的修订照旧满足 | 先决定或过期等待中的提议，再回退代码 |
| 0.70.1 之后的下一版 | core `0067_attachments`（C-005 AT1）：新表 `attachments`、`attachment_contents`、`attachment_segments`，三张都强制 RLS，七条策略、三个索引，函数 `attachment_transition_allowed`、`attachments_guard`、`attachments_release_content`、`attachment_chat_readable`、`attachment_workspace_bytes`，以及两个触发器 | 可逆 | 纯新增：上一版代码不读不写这三张表；上一版的 `purge_workspace` 按 `workspace_id` 列找到它们、按外键排好顺序，删工作区时一并删除。CI 可逆性探针在本 PR 上对上一版实测 | 只需回退代码，表留着。要撤 schema：`drop table attachment_segments, attachment_contents, attachments;`，再删上面五个函数，最后删 `schema_migrations` 里 core 67 那一行。撤掉会丢掉所有已存的附件，要找回只能从升级前的备份恢复 |
| 0.70.1 之后的下一版 | core `0068_outbox_next_attempt`（遗留 1068）：`outbox` 加可空列 `next_attempt_at timestamptz` | 可逆 | 纯新增：上一版的认领与计数都列出自己的列名，不读不写这一列；回退代码后派发器忽略它，回到按轮询间隔重试 | 只需回退代码。要撤 schema：`alter table outbox drop column next_attempt_at;`，再删 `schema_migrations` 里 core 68 那一行 |
| 0.70.1 之后的下一版 | linkage `0006_goal_awaiting_confirmation_notifications`（遗留 1065）：约束 `notifications_kind_subject` 多一种 kind `goal_awaiting_confirmation`（对象类型 `goal_run`） | 可逆 | 上一版（0.70.1）没有这张表，linkage 0004–0006 同在这一版；带 0004 的版本只列、只数它 `KNOWN_KINDS` 里的种类，这种行不进它的任何读，下次升级又出现 | 只需回退代码。要撤 schema：先删这种 kind 的行，再按 linkage 0005 重建约束 |
| 0.70.1 之后的下一版 | core `0069_attachment_units`（C-005 AT4c）：新表 `attachment_units`（强制 RLS，同 `attachment_segments`），`attachments` 加 `error_reason`、`parse_attempts` 两列，重定义 0067 的 `attachments_guard`、`attachments_release_content` | 可逆 | 纯新增：上一版代码不读不写新表与新列，它写的行（`parse_attempts` 取默认 0，`parse_failed` 可以没有原因）照旧过重定义后的守卫；工作区清除按 `workspace_id` 找到新表 | 只需回退代码（回退前先删解析服务容器，见 §3.257）。要撤 schema：`drop table attachment_units`，`alter table attachments drop column parse_attempts, drop column error_reason`，按 0067 原文重建那两个函数，再删 `schema_migrations` 里 core 69 那一行；丢的是就绪文档的页与工作表、失败原因、处理中文件的交接计数 |
| 0.70.1 之后的下一版 | llm-usage `0005_counted_tokens`（遗留 967 阶段 2）：`llm_usage` 加列 `counted_tokens`（回填成四项全额之和），约束 `llm_usage_counted_tokens`（不低于新 token、不高于用量），插入触发器 `llm_usage_counted_tokens_default`（没写这一列的按全额补） | 可逆 | 上一版插入时不写这一列，由触发器按全额补上；上一版不读它。本版按新权重记下的行留着；撤 schema 后再应用，所有行都按全额回填 | 只需回退代码（只回退代码时的预算判定见下面 task 0018 那一行）。要撤 schema：先删约束 `llm_usage_counted_tokens`、触发器 `llm_usage_counted_tokens_default` 及其函数，再删列和 `schema_migrations` 里 llm-usage 5 那一行 |
| 0.70.1 之后的下一版 | task `0018_tokens_counted`（遗留 967 阶段 2）：`tasks` 加列 `tokens_counted`（`not null default 0`，回填成 `tokens_used`），约束 `tasks_tokens_counted`（0 ≤ 计入量 ≤ 用量），更新触发器 `tasks_tokens_counted_default`（只动 `tokens_used` 的更新按全额计入） | 可逆 | 上一版插入 Task 时这一列取默认 0；它只动 `tokens_used` 的更新由触发器按全额计入；上一版不读它。只回退代码时，上一版按 `tokens_used` 全额判：全额已超预算、计入量还没超的 Task，下一次模型调用就 `budget_exhausted`，所在目标会暂停，子 Task 也分不到预算。方向安全（只会提前停），回退前可先给仍在跑的目标调高上限或暂停 | 只需回退代码。要撤 schema：先删约束 `tasks_tokens_counted`、触发器 `tasks_tokens_counted_default` 及其函数，再删列和 `schema_migrations` 里 task 18 那一行 |
| 0.70.1 之后的下一版 | task `0019_task_budget_lent`（遗留 971、365）：`tasks` 加列 `budget_lent_by`（外键 `tasks_budget_lent_by_fkey`）、`budget_lent`、`budget_returned`，约束 `tasks_budget_lent`，触发器 `tasks_budget_lent_guard`（借出方与借出量不变，还回量只在结束后写一次） | 可逆 | 加列不重写表，都可空或有默认值；上一版不认这几列，只在目标里借、不还。本版建的子 Task 在上一版下结束时不还，之前借出的预算不再还给调用方，调用方只会偏少、不会偏多 | 只需回退代码，列留着。要撤 schema：内核停着时按迁移头的语句删触发器 `tasks_budget_lent_guard` 及其函数、约束 `tasks_budget_lent` 与 `tasks_budget_lent_by_fkey`、三列，再删 `schema_migrations` 里 task 19 那一行 |
| 0.70.1 之后的下一版 | task `0020_task_handoff_judgments`（遗留 967 阶段 3 W3-1）：新表 `task_handoff_judgments` 与守卫函数 `task_handoff_judgments_guard` | 可逆 | 纯新增，上一版不认这张表；出站队列里的 `TaskHandoffReported` 在上一版没有消费者，被直接标为已派发。上一版的结果契约不认 `unfinished`，带这个字段的上报被拒并写明字段名；只有回退前启动的 Worker 会给模型这个字段，去掉它再报一次即可 | 只需回退代码，表留着。要撤 schema：内核停着时 `drop table task_handoff_judgments; drop function task_handoff_judgments_guard();`，再删 `schema_migrations` 里 task 20 那一行 |
| 0.70.1 之后的下一版 | task `0021_task_continued_from`（遗留 967 阶段 3 W3-2）：`tasks` 加列 `continued_from`（外键 `tasks_continued_from_fkey`），唯一索引 `tasks_continued_from_uidx`（一个 Task 最多被续一次），触发器 `tasks_continued_from_guard` | 可逆 | 上一版的内核不认这一列，也不续作 | 只需回退代码，列留着。要撤 schema：内核停着时 `drop trigger tasks_continued_from_guard on tasks; drop function tasks_continued_from_guard(); drop index tasks_continued_from_uidx; alter table tasks drop constraint tasks_continued_from_fkey, drop column continued_from;`，再删 `schema_migrations` 里 task 21 那一行 |
| 0.70.1 之后的下一版 | goal `0025_step_continuation`（遗留 967 阶段 3 W3-2）：`step_runs` 加列 `continues_task_id`，约束 `step_runs_continues_task`，触发器 `step_runs_continuation_guard`；`step_run_transition_allowed` 多两条边 running → ready、waiting → ready，重述 goal 0003 的 `step_runs_status_guard` | 可逆 | 上一版的推进器不续作，它的步骤转移不写这一列。本版留在 ready 等续作的步骤，上一版会当普通尝试启动、拿不到交接；这一列还记着 Task 时那次启动会被约束拒绝（上一版的 UPDATE 不动这一列），所以回滚前要清掉。上一版的测试断言转移表等于它自己的边集，`reversibility-deltas.json` 记了这一处 | 回滚前先 `docker compose stop kernel`，再执行迁移头部那条 `update step_runs set continues_task_id = null where continues_task_id is not null`（步骤仍是 ready），再按 §5 切回上一版；新内核还在跑时清，推进器可能马上又写进一条续作。要撤 schema：内核停着时按迁移头恢复 goal 0001 的 `step_run_transition_allowed` 与 goal 0003 的 `step_runs_status_guard`，删触发器 `step_runs_continuation_guard` 及其函数、约束 `step_runs_continues_task` 与列，再删 `schema_migrations` 里 goal 25 那一行 |
| 0.70.1 之后的下一版 | core `0070_principal_api_key_id`（遗留 1118）：`principals` 加列 `api_key_id`（给每把已签的 key 回填一个），约束 `principals_api_key_id_with_hash`，触发器 `principals_rekey_api_key_id` | 可逆 | 上一版的代码不提这一列；触发器让 id 跟着它写的 key 走（签、换、清都一样），约束不会拒绝它的写入 | 只需回退代码。要撤 schema：内核停着时执行迁移头注释那条语句（删触发器与函数，删列连带约束），再删 `schema_migrations` 里 core 70 那一行 |
| 0.70.1 之后的下一版 | task `0022_task_delegation_origin`（遗留 1118）：`tasks` 加列 `origin_session_id`（外键 `tasks_origin_session_fk`）、`origin_api_key_id`，约束 `tasks_delegation_origin_one_kind`，触发器 `tasks_delegation_origin_guard`、`worker_runs_delegation_origin_inherited`；回填客户端会话来源 | 可逆 | 上一版写和读 `tasks` 都点名列，从不写这两列，它起的 Task 没有来源，不会因此被拒。一个条件：本版起的带来源的 Task，在上一版下它的 Worker 不能再起子 Worker（`worker_runs_delegation_origin_inherited` 拒绝，按失败处理） | 只需回退代码；回退后那些带来源的 Task 再委派会失败，要继续就重新起。要撤 schema：内核停着时执行迁移头注释那条语句（两个触发器及函数，两列连带约束），再删 `schema_migrations` 里 task 22 那一行 |
| 0.70.1 之后的下一版 | linkage `0007_task_no_progress_notifications`（遗留 967 阶段 3 W3-3c）：约束 `notifications_kind_subject` 多一种 kind `task_no_progress`（对象类型 `task`） | 可逆 | 上一版（0.70.1）没有这张表，linkage 0004–0007 同在这一版；带 0004 的版本只列、只数它 `KNOWN_KINDS` 里的种类，这种行不进它的任何读，下次升级又出现；它没有 `TaskNotContinued` 的消费者，出站行直接标为已派发 | 只需回退代码。要撤 schema（内核停着）：先删这种 kind 的行，再按 linkage 0006 重建约束，再删 `schema_migrations` 里 linkage 7 那一行（不删的话下次升级跳过 0007，旧约束拒绝这种 kind，出站行进死信） |
| 0.74.0 | core `0071_gate_change_scope`（遗留 1153）：`gate_instances` 加列 `change_scope_announced`（jsonb）、`change_scope_allowed`（text[]），都可空、无默认、不回填 | 可逆 | 纯新增，上一版不读也不写这两列 | 只需回退代码，内核与 docker 门一起回退（§3.265）。两列留着，下次升级沿用已设的名单 |
| 0.74.0 | governance `0050_service_session_expiry`（遗留 1139）：给没有 `expires_at` 的 active 服务会话补上名下 Handle 最晚的到期时间，只写数据、不改结构 | 可逆 | 上一版已经会读这一列，只是新开的服务会话又不写；校验 Handle 看它自己的期限，不看这一列 | 只需回退代码，补上的值留着 |
| 0.77.0 | core `0072_turn_queue`（遗留 1180）：`activities` 加列 `started_at`（默认 `now()`，旧 Turn 填成 `created_at`）和约束 `activities_queued_not_started_check`；唯一索引 `activities_one_running_turn_per_agent_uidx`、`activities_one_open_turn_per_chat_uidx`，普通索引 `activities_open_turns_idx`、`activities_turns_started_idx` | 可逆 | 上一版从不写 `queued`，插入时不点名 `started_at`；「一个智能体最多一个 `running`」只管带 `metadata.startAttempt` 的 Turn，上一版不写它，照旧可以同时有几个；「一个对话最多一个没结束的 Turn」对它就是 core 0008 已有的那条 | 只需回退代码。回退那一刻还在排队的 Turn 要用 §3.270 那条语句收尾，否则那个对话发不了消息 |
| 0.77.0 | goal `0026_class_reason_deliverable`（A3）：重定义 goal 0015 的 `goal_planning_class_reasons_valid`，原因码名单多 `approval_step_changed`、`deliverable_changed` 两个 | 可逆 | 只放宽名单，已有的行都还合格；上一版读得懂这两个码，从不写 | 只需回退代码，最早退到 v0.76.0：再往前的版本读不了带 `deliverable` 的计划，目标页打不开。要撤 schema：没有哪一轮的 `class_reasons` 用到这两个码时，按 goal 0015 原文重建函数，再删 `schema_migrations` 里 goal 26 那一行 |
| 0.77.0 | goal `0027_goal_refutations`（RS3）：新表 `goal_refutations`，带触发器 `goal_refutations_guard`、部分唯一索引 `goal_refutations_live_uidx`、索引 `goal_refutations_goal_run_idx`，按工作区的 RLS，应用角色只有 select / insert / update | 可逆 | 纯新增，不动已有表、不回填；上一版不读也不写这张表 | 只需回退代码，表留着。回退期间被标为「实际没达成」的目标又读成原来的先例极性，升回来恢复，不丢数据。要撤 schema（内核停着）：删表、删函数 `goal_refutations_guard()`，再删 `schema_migrations` 里 goal 27 那一行；写下的反证随表没了，审计里的 `goal_run.refute` 还在 |
| 0.78.0 | goal `0028_step_approvals`（GO19a-1）：`step_runs` 加列 `kind`（默认 `worker`，插入触发器 `step_runs_kind` 按计划条目写），约束 `step_runs_waiting_reason_values` 与 `step_runs_failure_category_values`（换掉 `step_runs_failure_category_check`）按种类重述，触发器 `step_runs_approval_guard`、`step_runs_withdraw_approval`；新表 `step_approvals`（守卫 `step_approvals_guard`、RLS 策略 `step_approvals_visibility`、两个索引，应用角色只有 select / insert / update），函数 `step_approval_readable`、`step_approval_transition_allowed` | 可逆 | 上一版不读不写新列和新表，它建的步骤由触发器写上种类。Worker 步能写的等待原因与失败分类没有变。上一版的推进器到了审批步或正等着的审批步就 `paused(needs_decision)`，请求人能取消或修订；它结束那一步时触发器把没决定的询问撤回 | 只需回退代码，最早退到 v0.76.0（见 goal 0026 那一行；审批步自己要求的是 v0.75.0）。回退前先看有没有等着决定的检查点：`select goal_run_id, requester_id, expires_at from step_approvals where status = 'pending'`，有就告诉请求人，这些目标会暂停，升回来后继续；期间到期的，升级后第一次推进记成过期。要撤 schema：内核停着、且没有计划含审批步时，先撤 task 23（下面那一行，它的触发器读 `step_runs.kind`，留着的话之后给任何目标步骤建 Task 都报错），再照迁移头部的语句，再删 `schema_migrations` 里 goal 28 那一行；谁批过什么随表没了，审计 `step_approval.*` 与 Decision 还在 |
| 0.78.0 | governance `0051_step_approval_decision_subject`（GO19a-1）：重定义 governance 0028 的 `decision_subject`，多认一种 Activity `goal.step_approval_decision`，它的 Decision 归到那个目标 | 可逆 | 只多一个分支，已有的 Decision 归属不变，不回填。归属写在 `decisions.goal_run_id` 这一列，所以上一版也按目标限制谁能读，不会落到「工作区可见」 | 只需回退代码。要撤 schema：没有这种 Activity 的 Decision 时，按 0028 原文重建函数，再删 `schema_migrations` 里 governance 51 那一行 |
| 0.78.0 | task `0023_goal_step_tasks`（GO19a-1）：`tasks` 加插入触发器 `tasks_goal_step_kind`，不许给目标里不是 Worker 的步骤建 Task | 可逆 | 上一版只给 Worker 步建 Task | 只需回退代码。要撤 schema：删触发器与函数，再删 `schema_migrations` 里 task 23 那一行 |
| 0.79.0 | linkage `0008_step_approval_notifications`（GO19a-1）：约束 `notifications_kind_subject` 多两种 kind `step_approval_pending`、`step_approval_decided`（对象类型都是 `step_approval`） | 可逆 | 只放宽约束。上一版只列、只数它 `KNOWN_KINDS` 里的种类，这种行不进它的任何读，下次升级又出现（其间点过「全部已读」的，已经是已读）；它没有 `StepApprovalUpdated` 的消费者，那样的出站行直接标为已派发，那一次就没人收到通知，检查点本身升回来后在 `list_step_approvals` 里 | 只需回退代码。要撤 schema（内核停着）：先删这两种 kind 的行，再按 linkage 0007 重建约束，再删 `schema_migrations` 里 linkage 8 那一行（不删的话下次升级跳过 0008，旧约束拒绝这两种 kind，出站行进死信） |
| 0.79.0 | worker `0016_worker_run_skill_reads`（遗留 1238）：新表，加一次回填 | 可逆 | 上一版不读也不写它。上一版跑过的那段时间里的运行没有这张表的行，再升回来后显示成没读；把 0016 末尾那条 `insert … on conflict do nothing` 再跑一次就补齐。要撤 schema：`drop table worker_run_skill_reads`，再删 `schema_migrations` 里 worker 16 那一行 |
| 0.80.0 | worker `0017_worker_run_skill_prompt`（遗留 1238）：`worker_run_skills` 加一个可空列 `prompt_placement` | 可逆 | 上一版不读也不写它；那段时间的运行为 null，也确实没有放正文 | 只需回退代码。要撤 schema：删这一列，再删 `schema_migrations` 里 worker 17 那一行 |
| 0.80.0 | goal `0029_check_baselines`（RS2-1）：`goal_runs` 加列 `baselines_required`（默认 false，重述 goal 0023 的 `goal_runs_status_guard`，只有确认能写它）；新表 `goal_check_baselines`（守卫 `goal_check_baselines_guard`、按工作区的 RLS、三个索引，应用角色只有 select / insert / update），函数 `goal_steps_started`、`goal_check_baseline_supports`，`goal_acceptance_checks` 加触发器 `goal_acceptance_checks_baseline`（I-BL1、I-BL2） | 可逆 | 上一版不读不写新表，它确认的目标没有标记，新触发器不管它们。新版确认、基线已经看成的目标，在上一版上照常通过。基线还没看成的，在上一版上停在「运行中」不动（没有东西会再推进它），请求人暂停再继续后照样开步骤；它和回退期间修订了检查的目标一样，验收过不了，试满次数后 `paused(needs_decision)`，不会被记成达成。因为检查和计划说的不一样而停在第一步之前的目标，上一版自己不会推进；请求人在上一版上按「继续」，步骤会不看检查直接开始，同样验收过不了：回退期间别按，等升回来再决定，或者取消。演练里看 `STEP rollback-held` 一行。新表对 `observations` 的外键让上一版的观察压缩拒绝运行，退回去那次 `apply-release.sh` 的结果是 `RESULT degraded=observations-compaction`：没有删任何东西，不用补做，升回来那次照常跑；`reversibility-deltas.json` 记了这一处 | 只需回退代码，最早退到 v0.76.0（见 goal 0026 那一行；带 `intent` 的计划自己要求的是 v0.75.0）。回退前先看有没有还没看成基线的目标：`select distinct goal_run_id from goal_check_baselines where status = 'pending'`，有就等它们看完（正常几秒）再停内核。回退期间，计划里写了 `hold` 的目标暂停后不能在控制台修订（上一版的修订输入不认这个字段，只能把整条检查去掉）：等升回来再修订，或者取消。升回来后请求人按「继续」，缺的基线会补看，这时步骤已经开始过，记录里会写明。要撤 schema：内核停着、没有计划含 `intent: "hold"` 时，按迁移头部的次序删触发器、表、四个函数，重跑 goal 0023 的 `goal_runs_status_guard`，删列，再删 `schema_migrations` 里 goal 29 那一行 |
| 0.80.0 | core `0073_audit_unattributed_login_lock`（遗留 1248）：约束 `audit_records_actor_shape` 对没有操作人的平台行多放宽一个动作 `user.login_locked`，以 `not valid` 重建 | 可逆 | 只放宽。上一版从不写这个动作，读这种行和读别的平台行一样（上一版控制台把操作者写成「主机操作员（未署名）」） | 只需回退代码，审计行留着 |
| 0.80.0 之后的下一版 | core `0074_gate_misconfigured_health`（遗留 1185）：`gate_instances` 加列 `unusable_operations`（默认空数组），`health` 的取值多一个 `misconfigured`，约束 `gate_instances_misconfigured_names_operations` 要求它至少点名一个操作 | 可逆 | 只放宽加新列，不回填；门每分钟自报一次，上一版照旧写 `ok`，不碰新列 | 只需回退代码，列和约束留着 |
| 0.80.0 之后的下一版 | core `0075_workspace_gate_detachments`（C-011）：新表，一行是工作区断开一个系统的一段时间，带部分唯一索引、按工作区的 RLS，应用角色只有 select / insert 和两个 `reattached_*` 列的 update | 可逆 | 纯新增，不动已有表。**回退会重新打开一件事**：上一版不读这张表，断开的系统又能被只读调用；授权和自动批准已经撤了，不会回来 | 只需回退代码，但先照下面「断开过系统的只回代码」数一遍；再升级上来断开仍然有效 |
| 0.80.0 之后的下一版 | core `0076_gate_log_scope`（遗留 1164）：`gate_instances` 加两个可空列，`log_scope_announced`（门报的平台服务名）和 `log_scope_allowed`（平台管理员点了名的） | 可逆 | 只加列，不回填；上一版读写这张表都写明列名，不碰这两列。**回退会重新打开一件事**：上一版的 docker 门不看这份名单，平台自己服务的日志又都读得到 | 只需回退代码，列和名单留着，再升级上来名单仍然有效；只退内核、门还是新的时，平台服务的日志一律读不到 |
| 0.80.0 之后的下一版 | goal `0031_operation_steps`（GO19b-2）：`step_runs` 加可空列 `action_request_id`，约束 `step_runs_action_request_kind`，重述 goal 0025 的 `step_runs_status_guard`（转移时许改这一列），加触发器 `step_runs_operation_guard`（操作步开始时要记下平台替它提的请求，那条请求没跑成就不能成功） | 可逆 | 上一版不读不写这一列，也不开始操作步；新触发器只管操作步。这一版的目标里可以有操作步（GO19b-4）。上一版读得出这种目标，到了操作步就 `paused(needs_decision)`，请求人能取消；升回来点「继续」，步骤接着走 | 只需回退代码，最早退到 v0.76.0（见 goal 0026 那一行）。要撤 schema：先撤 governance 52（下一行），再照迁移头部的次序，再删 `schema_migrations` 里 goal 31 那一行 |
| 0.80.0 之后的下一版 | governance `0052_platform_action_requests`（GO19b-2）：`action_requests` 加可空列 `step_attempt`，约束 `action_requests_platform_origin`、`action_requests_step_attempt_origin`，部分唯一索引 `action_requests_step_attempt_uidx`，插入触发器 `action_requests_platform_guard`（只管 `actor_runtime = 'platform'` 的行），重述 governance 0022 的 `action_requests_step_run_immutable`（多管尝试号和来源不可变） | 可逆 | 上一版只写 `human` 与 `pi`，不写新列，也从不改一条请求的来源。平台提的请求在上一版上照样能批、能拒，批了就会执行：执行的时候只看请求这一行 | 只需回退代码。回退前看一眼有没有平台提的、还没结束的请求：`select id, status, step_run_id from action_requests where actor_runtime = 'platform' and status in ('pending_approval', 'approved', 'auto_approved')`；有而又不想在回退期间执行，先取消它们的目标。要撤 schema：内核停着、没有平台提的请求时，照迁移头部的次序，再删 `schema_migrations` 里 governance 52 那一行 |
| 0.80.0 之后的下一版 | llm-usage `0006_usage_purpose`（E4-1b）：`llm_usage` 加可空列 `purpose`，约束 `llm_usage_purpose`（只认 `memory`，且 `turn_id` 为空），先 `not valid` 再校验，校验时读一遍这张表，不回填 | 可逆 | 上一版不读也不写这一列，合计照样算这些行 | 回退代码时 llm-proxy 与内核一起退（本来同版）。要撤 schema：内核停着时删列（约束随列删掉），再删 `schema_migrations` 里 llm-usage 6 那一行；哪些调用是记忆的随之丢失，token 与费用不丢 |
| 0.80.0 之后的下一版 | worker `0018_procedure_pinned_operations`（GO19b-3）：`procedures` 加可空列 `pinned_operations`（流程发布时每个操作步的定义），约束 `procedures_pinned_operations_published`（草稿不能有），重述 worker 0005 的 `procedures_block_published_mutation`（多管这一列） | 可逆 | 上一版不读不写这一列。它发布的流程版本这一列是空的，升回来后照样能照着做。这一版起带操作步的流程能生成目标（GO19b-4），这一列是空的版本要再发布一次才行，流程页会写明；在上一版上，带操作步或检查点的流程只能照着做，钉住它们的定时任务到点建不成目标（见下一行） | 只需回退代码。要撤 schema：照迁移头部的次序，再删 `schema_migrations` 里 worker 18 那一行 |
| 0.80.0 之后的下一版 | goal `0032_trigger_run_operation_changed`（GO19b-3）：约束 `trigger_runs_failure_check` 多一个取值 `operation_changed` | 可逆 | 只放宽。这一版的定时任务收带操作步的流程（GO19b-4），动作的定义换过时会写出这个值；上一版的控制台没有这个取值的说法，碰到它就出错：看得到这种定时任务的人，只要它最近一次运行是这个结果，定时任务列表整页打不开，它自己的详情页也打不开；收到过这种通知的人，通知页整页打不开，在铃里切到「通知」时整个控制台变空白，刷新就回来。回退以后到点的带操作步或检查点的定时任务都记 `plan_refused`，不会动手；连着到了它设的次数就自动暂停，升回来不会自己恢复，要创建人去恢复 | 只需回退代码。回退前数两处：`select trigger_id, count(*) from trigger_runs where failure = 'operation_changed' group by 1`，`select recipient_id, count(*) from notifications where kind = 'trigger_run_failed' and data->>'failure' = 'operation_changed' group by 1`。都是 0 行就没有影响。不是 0 行也照样回退，接受上面几处在回退期间打不开，告诉这几个人；不改这些记录。到点再运行一次，列表就恢复，详情页和通知要等升回来。要撤 schema：第一条数出来是 0 行时，照迁移头部重建约束，再删 `schema_migrations` 里 goal 32 那一行 |

**断开过系统的只回代码（0.80.0 之后的下一版，C-011）**：回退前先数一遍，只读，在 `postgres` 容器里用 `psql` 跑：

```sql
select case when l.gate_id is null then 'self' else 'catalog' end as origin, count(*)
  from workspace_gate_detachments d
  left join workspace_gate_links l
    on l.workspace_id = d.workspace_id and l.gatekeeper_object_id = d.gatekeeper_object_id
 where d.reattached_at is null
 group by 1;
```

没有行：直接回退。`self`（工作区自己接入的）：平台管理员在回退前把这些连接逐个暂停，只影响那个工作区，再升级后恢复。
`catalog`（平台目录里的）：停用门实例会影响所有用它的工作区，没有只停一个工作区的办法，由维护者当场定：停用，或者接受它在上一版里又能被只读调用。

**带着等人的检查点只回代码（v0.79.0，GO19a-2）**：不需要先清掉等人的目标。回到 v0.78.0，检查点继续等，但那一版没有地方回答，会一直等到到期；
回到 v0.76.0，目标暂停为「需要决定」，升回来后请求人点「继续」。v0.77.0 同样不认得检查点，按同样的结果推断，没有单独走过。演练里看 `STEP rollback-checkpoints` 一行。

**CI 可逆性探针实测（2026-10-02，S9 D4，`reversibility-probe.yml` 以 `workflow_dispatch` 补跑）**——v0.16.0 起
"依据"列只有读代码推理的几行，现在都有了跑出来的证据（v(n-1) 的 kernel 测试套件在 v(n) 迁移后的库上）：

| v(n-1) 代码 → v(n) schema | 覆盖的迁移 | 结果 | 覆盖说明 |
|---|---|---|---|
| v0.13.2 → v0.14.0 | core 0030、0031 | 123 / 123 测试文件通过 | `workspaces` / `chats` 的读写在共享库套件里都有 |
| v0.14.0 → v0.15.0 | core 0032 | 131 / 131 通过 | 普通审计行的写入在共享库套件里；`workspace_id is null` 的平台审计行只在自建私有库的 platform-* 套件里写——那部分对 0032 无信号，但 0032 只放宽约束，旧代码合法的写入在新约束下必然合法 |
| v0.19.0 → v0.20.0 | worker 0003 | 140 / 140 通过 | 三张表的提议 / 发布 / 读在共享库套件里；旧代码从不删除这三张表的行 |
| v0.22.0 → v0.23.0 | governance 0012 | 143 / 143 通过 | `agent_profiles` 的读写（`setAgentProfile` / 请求执行路径）在共享库套件里 |
| v0.34.0 → v0.35.0 | core 0033 | 149 / 149 通过 | 本体提议 / 发布 / 读在共享库套件里；旧代码从不删除 `ontology_versions` 的行 |
| v0.35.1 → #400 | core 0034 | 149 / 149 通过（#400 的 PR 自动探针） | 修订发布（v0.35.1 先发布、后弃用的顺序，正是延迟约束要放行的情形）在共享库套件 `manifest.test.ts` 的 S3.12 组里；自建私有库的 platform-* 套件只跑 v0.35.1 自己的迁移，对 0034 无信号 |
| v0.38.0 → #436 | core 0035、governance 0015 | 161 / 161 通过（#436 的 PR 自动探针） | 吊销、Evidence / Fact 写入、工作区状态读取、平台设置读取都在共享库套件里；`ontology-guard` / `worker-result` 两个 v0.38.0 套件在工作区事务里改自己工作区的 `ontology_enforcement`，正是兼容放行保留的那一种写入（本地实测：去掉 `workspaces_own_ontology_enforcement` 后这两个套件 4 个用例失败）；平台事务对 `workspaces` / `platform_settings` 的写入主要在自建私有库的 platform-* 套件里，那部分跑 v0.38.0 自己的迁移、对两条迁移无信号，由本 PR 的 `write-confinement.integration.test.ts` 在新 schema 上覆盖 |

结论：以上迁移"可逆"由推理升级为实测（空库上的 schema 兼容性；依赖生产数据的部分不在其内）。此前这里写的
`drill-upgrade.sh --to v0.15.0 --ack-live-restore` 主机 PROBE 不再需要——它的回滚会覆盖活库，维护者 2026-10-02 选择
不用（S9 D4 方案 (b)）。以后每个改动迁移的 PR 自动跑同一个探针（BASE = 最新发布 tag）。

**规则**：任何一次发布如果表里出现"不可逆"，必须在合并那次 release PR **之前**把这条不可逆标注
手工加进它自己的 `CHANGELOG.md` 那一节（本文件 §5"回滚一次还没合并的 release PR"已经说明这个
PR 允许人工改动）——写清楚是哪个迁移、为什么不可逆、回退必须用哪次备份。`scripts/drill-upgrade.sh`
的 PROBE 输出（`PROBE old-code-on-new-schema ok|failed`）是这个判断的证据来源：一次真实升级前
（或候选 tag 定下来后）跑一遍 `drill-upgrade.sh --to <候选 tag> --ack-live-restore`，PROBE 结果
连同上面表格式的推理一起，决定要不要在这次发布的 CHANGELOG 里加标注。
