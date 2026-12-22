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
   `fix:` → Bug Fixes，`feat!:`/`BREAKING CHANGE:` → 触发 major——本仓库 commit 已经在用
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

> §3.1–§3.132（0.63.0 及之前的版本）在 `../archive/release-host-steps-3.1-3.132.md`，§3.133–§3.220（0.64.0 到 0.70.1）在 `../archive/release-host-steps-3.133-3.220.md`，按节号查（都是 2026-11-27 移出，原文未改）。这些节的空标题原先留在这里，2026-12-11 删去：主机已在 v0.70.1，`host-upgrade-brief` 只列目标 tag 有、主机版本没有的标题，用不到它们（巡检 12-11，release.md 离上限不到 5%）。下面从 §3.221 起是全文。

### 3.221 转义引号的值也读到紧贴着收尾引号写的字（遗留 948，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。

- **以前漏在哪**：§3.220 只让 `"…"`、`'…'` 值往后读；转义引号的值读到收尾引号就停，紧贴着写的字照原样留下。`\"…\"` 值（`token=\"x\"<密钥>`，写在 JSON 字符串里、引号都转义了的 `{"cmd":"APIKEY=\"TOKEN=\"\"<密钥>\"\"\""}`），值里有 `\"` 的 `password="a\"b"<密钥>`，被一个转义的引号收住的 `password="a\"<密钥>`、`password: '\'a<密钥>`，都露。v0.69.2、v0.70.0、main 也露。
- **现在怎么读**：
  - `\"…\"` 值（多转义几层的 `\\\"…\\\"` 也是）收尾后，紧贴着的字照 §3.220 读到空白或引号为止：`token=\"x\"<密钥> y` 写成 `token=\"[redacted]\"[redacted] y`。
  - 值里有 `\"` 的 `"…"`：读到第一个没被转义的 `"`，后面紧贴着字时连字一起读（`quotedValue`）；以前只有后面是空白、标点或行尾时才这样读，否则退回读到第一个 `"`，在 `\"` 那里停。`password="a\"b"<密钥> y` 写成 `password="[redacted]"[redacted] y`。
  - 被转义的引号收住的值也往后读：§3.220「收尾引号前有反斜杠不往后读」这一条去掉。`password="a\"<密钥> y` 写成 `password="[redacted]"[redacted] y`，`password: '\'a<密钥> y` 写成 `password: '[redacted]'[redacted] y`。
  - 写法同 §3.220：引号里的部分和后面的字各写一个 `[redacted]`，收尾引号（`\"` 照原样）留在原处，算一个值。
  - 六处收住，各是比 main 多露的写法，收住后照 main 读。前三处是生成器首跑时找到的（10 份 10 万行里共 9 行），后三处是 #501、#493 复看 #1600 时找到的：
    - 值里有下一对（`NEXT_SECRET_PAIR`，即 `'…'` 值里含着 `"` 的那种，`"…"` 读法会越过它）时，紧贴着的字不读，照 main 在第一个 `"` 那里停：往后读到词尾，那一对的值伸到外面的部分不再算交叉，就露了（`apikey="TOKEN='\"'"x'<密钥>`）。
    - 往后读过的词，不再当作「值在一个转义引号那里收得太早」，把后面紧跟着的一对读进来（`closedShortOfAPair`，`--passwd "\"a,TOKEN='"TOKEN:'"'<密钥>`）。
    - 新加一条交叉规则（`endsWhereALeftOutValueStopped`）：往后读到空白的词，里面一个没收尾的值正好停在同一处时，空白后面的下一对算在那个值里，和不往后读、那个值伸出来交叉时一样（`{password:\"x--apikey='<密钥>, api_key: \"a --apikey=…`）。只管往后读过的词：自己引号收住的值（`apikey:'token=\"' password:'…`）照 main 读。
    - 值里一个反斜杠紧贴在下一对的名字前时，`"…"` 读法把反斜杠和名字连起来当成一个转义读过去，没看出那里是下一对，就越过了它；现在转义后面是下一对的，同样照 main 停（`token:"\password='\"'"n'<密钥>`）。
    - `\"…\"` 值后紧贴着的字里，一串反斜杠整串读；后面跟着引号的，奇数个（转义这个引号）整串不读，偶数个（互相转义，引号是真引号）照 main 整串读到引号前。两个两个地读时，在 `\\\"` 中间停下，剩下的 `\"` 把它所在的 JSON 字符串收住，后面的规则就照这个读，main 遮住的值露了（`\"password\":\"APIKEY=TOKEN=\\\"\\\"y\\\"<密钥>`）。偶数个也不读时，词停在反斜杠前，后面交叉的读法跟着变，又露了 main 遮住的（`api_key = \"x', --password=""C:\\"' "<密钥>`），所以只收奇数个。`"…"`、`'…'` 值后紧贴着的字照 main 两个两个地读：那里奇数串整串不读时，串末的 `\\\"` 收住了外面那个 `\\\"…\\\"` 值，main 读过去遮住的就露了（`--passwd \\\"TOKEN='\\\\\\\"'x\\\\\\\"'<密钥> y`，#493 找到）。
    - 值读过第一个 `\"` 以后，再遇到任何密钥名加分隔符（`token:`、`--token `、`API_TOKEN=`，不论它的值怎么写），紧贴着的字都不读，照 main 停：main 在那个 `\"` 已经收了值，后面的对单独读，它的值或前面转义键的值越过收尾引号，遮住了后面的字；往后读到词尾，那一对就算在这个值里、不再交叉，main 遮住的露了（`token:"\"apikey,\"=\" token:="e <密钥>`、`api_key: "\"secretx\": \"a --token x y"x <密钥>`）。名字在第一个 `\"` 之前、或紧跟在反斜杠后面的，照样往后读（`api_key: "apikey:\""<密钥>`、`token:"\"x\token:e"<密钥>`，main 都露）。一开始收的是更窄的一种（值里用转义引号写的键、它的值跑过空白），#501 又找到别的写法，换成这一条后那种也包在里面，就去掉了。
  - 实时流：切点落在 `"` 后面时，补一个字再读、再去掉，不让这个引号收住值（§3.214）。补的字从 `x` 改成反引号：`x` 现在会被当成紧贴着的字读进值里，读出来的结尾不再是它，就退回只读切点之前的文本，那里引号收住了值，遮得比整段读多。
- **对比**（和 main 即 v0.70.1（#1597）、v0.70.0 比；五个生成器每 10 万行，种子 7 / 8）：
  - 整段：比 main、比 v0.70.0 多露的都是 0 行。比 main 少露：引号嵌套 7,169 / 7,274，偏重键名 6,131 / 6,172，偏重引号 1,507 / 1,543，偏重普通 JSON 键 3,365 / 3,252，值里接名字 2,267 / 2,204 行。
  - 实时流：比 main 的实时流多露的都是 0 行，少露：引号嵌套 7,169 / 7,275，偏重键名 6,134 / 6,173，偏重引号 1,507 / 1,543，偏重普通 JSON 键 3,366 / 3,253，值里接名字 2,267 / 2,204 行。比自身整段多露的：引号嵌套 0 / 1，偏重键名 36 / 26，偏重引号 5 / 5，偏重普通 JSON 键 40 / 61，值里接名字 0 / 1；main 的实时流比它自身整段多露 0 / 2、38 / 27、5 / 5、42 / 61、0 / 1 行。
  - 再读一遍还会变的行（每 3 万行，种子 7）和 main 一样：引号嵌套 2、偏重键名 2、偏重引号 3、偏重普通 JSON 键 24、值里接名字 25 行。#501 复看 #1600 时用两层 JSON 的生成器另测：键里带空白时每 10 万行多 9–10 行（main 不变），只多遮、不露，和遗留 952 同因：`\"…\"` 值后面紧贴着的字吃掉下一个键的开引号和前半截，第二遍从掩码后面的 `\": ` 再读一次（`\"token\": \"[redacted] passwordx\": \"[redacted]\"` 再读成 `\"token\": \"[redacted]\": \"[redacted]\"`）。
- **代价**：
  - 多遮：紧贴着转义引号写的字，一直遮到下一个空白或引号，同 §3.220。仓库自己 2,457 个文件、83.2 万行文本里，91 行和 main 读得不同，都是多遮（去掉掩码后是 main 读出的子序列），没有一行多露；多是写着这些写法的测试代码和文档（测试 71 行、文档 15 行、源码 5 行）。词中间的反引号、全角标点照 §3.220 算在词里：文档代码段里的 `password="a\"b"c` 后面紧跟着反引号和中文时，连着它们遮到下一个空白（遗留 953，挂起）。键里带空白的转义键（`\"token \"=`）紧跟在 `\"…\"` 值后面时，键名的前半截当成紧贴着的字遮掉（`\"token":\"\"token \"=\"<值>` 写成 `\"token":\"[redacted]\"[redacted] \"=\"[redacted]`），和 §3.220 里 `"x passwordx"` 那种（遗留 952，挂起）一样，只多遮。
  - 计数：紧贴着的字以前若另被读成一个值，算两个值，现在算在这个值里，算一个，同 §3.220。仓库里钉住的用例有 5 行因此 `redactedValues` 少 1，文本一字不变。生成器上文字和 main 一样、计数不同的行，每 3 万行 54–902 行（0.2–3%），几乎都是少计（引号嵌套上 1 行多计）。
  - 耗时，仍是线性的（最慢的几种写法 20 万、40 万、80 万字符的耗时成正比；以下都是三次测量取中位数）：日常文本整段和 main 持平（100 KB 的 release.md 17 对 19 毫秒，100 KB 的测试代码 5 对 5 毫秒），实时流 16、64、4,096 个字符一块是 main 的 0.9–1.1 倍。对抗写法（一种写法重复到 200 KB）整段至多约 1.9 倍，最慢的是 `password: '\'a `（49 到 93 毫秒），`token=\"x\"y ` 约 1.7 倍（69 到 120 毫秒）；实时流 7、16 个字符一块至多约 1.4 倍（`password="a\"b"` 后面接一长串 `y`，16 个字符一块，55 到 74 毫秒）。#501 提的长转义值（`password="\"` 接 10 万个 `x` 再接 ` token:a" y`）实时流 16 个字符一块约 1.3 倍（77 到 102 毫秒）。
  - 实时流扣得和 §3.220 一样久。
- **仍然露的**（v0.69.2、v0.70.0、main 也露）：
  - 紧贴着的字里又有引号、或以引号开头（遗留 949），转义引号收住的值也一样：`token=\"x\"\"<密钥>`、`token=\"x\"'<密钥>`、`password="a\"b"'<密钥>`。紧贴着的字以反斜杠开头的（`token="x"\"<密钥>`、`token="x"\\<密钥>`，遗留 948 里列着）也不读：反斜杠多是外面一层字符串的转义（`{"cmd":"token=\"x\"\nnext"}`），和以引号开头的一样要先分清，并进 949。`\"…\"` 值里又有转义一层的 `\\\"`（`{"cmd":"password=\"a\\\"b\"<密钥>"}`）在那里收尾，后面的 `b\"<密钥>` 是里面又有引号的字，也是 949：`b` 现在遮住（main 照原样留下），`<密钥>` 照旧。
  - 值里有上面那种下一对时，紧贴着的字不读（上面第一处收住）：`password="a\"b token='c"d'"<密钥> y`（另登记 P3）。值读过第一个 `\"` 以后有密钥名时也不读（上面第六处）：`password="a\" token=b"<密钥> y`，同是为了不比 main 多露收住的地方，并进同一条 P3。
  - 文字里本来就有掩码、后面紧贴着字（`run password="[redacted]"<密钥>y`），实时读法照原样留下（遗留 950）。
- **存量**：
  - 以前的版本给 `\"…\"` 值写下的是 `TOKEN=\"[redacted]\"<密钥>`：存量改写的规则多读这一种（`\"`、`\\\"`、`\\\\\"`、`\\\\\\\"` 四种转义层数），照新读法再读一遍，写成 `TOKEN=\"[redacted]\"[redacted]`，并计数（`notAlreadyRedactedInStore`）。`"[redacted]"`、`'[redacted]'` 后面紧贴着字的照 §3.220 读，不变。
  - 对比（旧行用 v0.70.0 写出，五个生成器每 3 万行，种子 7 / 8）：存量改写后，比 main 的存量改写、比旧行本身多露的都是 0 行；少露：引号嵌套 1,061 / 1,037，偏重键名 523 / 494，偏重引号 106 / 110，偏重普通 JSON 键 174 / 198，值里接名字 218 / 241 行。改了的行计数都大于 0，没改的都是 0。
  - 新版本写下的行，下一次升级会被改一次的：§3.220 的第一类（值被一个转义的引号收住、后面紧贴着字，`password="a\"b"c` 写成 `password="[redacted]"b"c`）不再产生，现在写成 `password="[redacted]"[redacted]`，存量改写不再改它。生成器上新写下的行被存量改写改的，每 3 万行 256–1,988 行，main 是 474–2,348 行；main 不改、这里改的行是 0。仓库自己的文本里，新写下的行下次升级会被改的有 7 行，都是第二类（文字里本来就有掩码），main 是 85 行（77 行第一类、8 行第二类）。再改一遍还会变的行和 main 一样。
- **升级影响**：没有需要手工执行的步骤。`scripts/apply-release.sh` 每次升级在 `BACKUP_NOW` 之后跑存量改写：以前存下的、紧贴着转义收尾引号的密钥（`TOKEN=\"[redacted]\"<密钥>`）这次遮住，计数进清洗报告。只计数、不改写的五类（`taskInputs`、`factProperties`、`objectProperties`、`auditResults`、`auditPayloads`）同 §3.220，看不到这种旧尾巴（遗留 951）。
- **回滚**（见 §5，没有迁移）：只回退代码。回滚后，紧贴着转义收尾引号写的字又照原样留下；存量改写已遮住的不会回来，要找回只能用那次升级的 `BACKUP_NOW` 备份。
- 下一次主机升级的提示要带上本节；还没升到 v0.70.1 的主机连同 §3.220。

### 3.222 门遮掉回答里自己注入的凭据（遗留 961，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。

- **以前漏在哪**：HTTP、MCP 两种传输的门把凭据放进请求头（`token` 写成 `authorization: Bearer …`，`apiKey` 写成 `x-api-key`，`headers` 每个值照原样）。目标的回答回显了请求时（回显或自省接口、调试用的错误体、`whoami`），这个值跟着结果回到 agent，再进模型。内核的密钥规则读的是密钥名后面的值，回显的 token 前面常常没有名字，出了门就没有地方能再遮。
- **现在怎么读**：门读完回答、交回结果之前，按这次调用真正放上请求的值逐字遮（设计文档 `docs/redaction-boundary-design-2026-11-27.md` §4.6，做法同 llm-proxy 遮它的模型 key）：
  - 遮哪些值：凭据放上请求头的每个值（去掉首尾空白，同 fetch 发出去的）；认证前缀（`Bearer `、`Basic `、`ApiKey `，任何一个词加空白）后面那一段；请求头值是一串 `名=值`（cookie、Rails 的 `Token token="…"`，`;` 或 `,` 隔开）时每一段的值，去掉一层引号。短于 8 个字符的不遮：回答里太多普通字符串会撞上。
  - 在哪里遮：HTTP 回答先按 JSON 解析（JSON 转义先还原），再遮每个字符串，键也遮；不是 JSON 的回答当文本遮。MCP 遮 `result`、JSON-RPC `error.message`（在截到 2 KB 之前遮，不留半个 token）、`isError` 的文字、`tools/list` 的回答。重定向的 `Location` 显示出来之前也遮。内核建连接时读 MCP `tools/list` 用的是同一个传输，也遮。
  - 认哪些写法：原样，或百分号编码（编码的字和原样的字可以混写，十六进制大小写都认，空格也认 `+`）；不是字母数字的字还认一次解析去不掉的转义：`\uXXXX`、`/` 写成 `\/`、HTML 与 XML 的字符引用（`&#47;`、`&#x2F;`、`&amp;` 等）。回答里的数字等于一个全是数字的值时也遮（目标把 key 解析成了数字，丢了精度的也认）。base64 等其它变换不认，截开的片段也不认。
  - 换成 `[redacted]`，同内核。门的日志记一行：这个调用的回答里有这个门自己的凭据几次、已遮，只记次数，不记值；托管在 gate host 的实例这一行是 `warn`，带 `gateId`。
  - 这次调用带了凭据、回答却嵌套深到遮罩走不完时，不原样交回，按「目标已收到请求、结果未知」失败（`its answer is nested too deep to check for this gate's credential`）。这种回答以前交回后也在序列化时失败。
  - CLI、SSH 两种传输不带凭据（`credentialRequired = false`），不涉及。
- **代价**：带凭据的调用，回答多走一遍、结果复制一份；不带凭据的调用不变。
- **仍然露的**：base64、哈希等变换过的凭据，目标拆开或截开写的值，短于 8 个字符的值。非 2xx 的回答体门本来不读、不交回。
- **升级影响**：没有需要手工执行的步骤。升级后门的日志里出现上面那一行时，说明那个目标在回显请求头，值得查一下目标那边。数一下升级后出现了几次（只数行，不看值）：`docker compose logs gate-host --since <升级时刻> | grep -c 'legacy 961'`。
- **回滚**（见 §5，没有迁移）：只回退代码。回滚后回显的凭据又跟着结果交回。
- 下一次主机升级的提示要带上本节。

### 3.223 docker 门的列表只回摘要，labels 只在 `container.inspect` 回（遗留 966，0.70.1 之后的下一版）

> 主机步骤：应用后；维护者本人：是

没有迁移。

- **以前**：`containers.list`、`compose.ls`、`compose.up` / `compose.down`（结果和 simulate）、`container.restart`（结果和 simulate）对每个容器都回整套 labels。compose 起的容器一个就有十几条（配置哈希、镜像摘要、compose 文件的路径和工作目录、镜像自带的 OCI 标签），十几个容器的列表有几万字符，超过 Worker 看得到的工具结果上限（16,000 字符）被从头截断，之后每次模型调用都把它重读一遍。v0.70.1 主机试验工作区实测：一次常规容器排查 34 秒耗尽预算，只调 `containers.list` 的一次只看到 18 个容器里的 14 个。
- **现在**：除 `container.inspect` 外，每个 Operation 对每个容器只回 `id`、`name`、`image`、`state`、`status` 和 compose 的 `project`、`service`（容器没有这个 label 就不带这个键）；`compose.ls` 列在项目下的容器不再重复写 `project`。一个容器的 labels 用 `container.inspect` 读。内核按 `result_mapping` 写的观察事实（name、image、state、status）和 Container 对象的标识都不变。
- **载荷预算**：`gatekeepers/docker/src/payload-budget.test.ts` 用 40 个 compose 容器的夹具（字段按真实长度，每个容器 18 条 labels）卡住列表类结果：每个容器不超过 320 个字符的紧凑 JSON，现在给模型的带缩进形式也要在 16,000 字符以下。实测 `containers.list` 11,845 字符（带缩进 13,766），以前的形状 56,858。以后门加字段把它撞破时，字段放进 `container.inspect`，或在同一个 PR 里写明理由调高预算。
- **Operation 描述**：`containers.list`、`compose.ls`、`container.inspect` 的描述写明各回什么、哪个参数能缩小范围。描述不在 Operation 定义摘要里，也不算要复核的清单变化，所以门重启后直接生效，不会出现 `definition_mismatch`，也不需要 `confirm_gate_manifest`。已经发布的 Operation 行存的是发布时的描述，仍是旧文字，要换就在目录里改。
- **不在这一版**：给模型的 JSON 不缩进，归遗留 967 的第一阶段（与按项截断一起改 `truncateToolResult`）；列表类的过滤与分页参数要改 `params_schema`，主机上要确认一次清单，和下一次 docker 清单改动合在一起做。
- **升级影响**：没有需要手工执行的步骤，`gatekeeper-docker` 随 `docker compose up -d --no-build` 换成新镜像。升级前已经提交、还没批的 `container.restart`、`compose.up`、`compose.down` 审批，simulate 里仍是带 labels 的旧形状，批准后照常执行。
- **应用后核对（victor 手动）**：在试验工作区的「使用 → 对话」里让入口智能体做一次常规的容器排查（它派 ops-runner），再打开「使用 → 任务 → 这个任务」，在「Worker 报告的工具调用」里展开 `containers.list` 或 `compose.ls` 那一行看「结果」：没有 `labels` 键，compose 起的容器每项有 `project`、`service`，结果是完整的 JSON，末尾没有被截断。远程会话不做这一步，只把维护者贴回的结论记进验收。
- **回滚**（见 §5，没有迁移）：只回退代码，列表又带回全部 labels。
- 下一次主机升级的提示要带上本节。

### 3.224 本人修改密码写一条平台审计（遗留 965，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。

- **以前**：用户在控制台自己改密码（`POST /api/auth/password`），这个人的其他控制台会话、各工作区成员身份的 API key、`mcp_session` 与入口凭证都被吊销，却不写审计。管理员重置密码记成 `reset_user_password`，本人修改只在 HTTP 访问日志和 `users.updated_at` 里留下痕迹。
- **现在**：本人修改密码写一条平台审计 `user.password_changed`，和改密码、吊销在同一个事务里：记在这个用户名下，资源是这个用户，载荷是登录名、是否是被要求改的（`required`，即账号带着 `must_change_password`：重置或临时密码之后的那一次）、吊销了几个控制台会话、吊销了几个成员身份的 API key、会话与入口凭证（`consoleSessionsRevoked`、`membershipAccessRevoked`；成员身份本身留着），只记个数，从不记密码。当前密码不对、被锁、新密码太弱而被拒的修改不写（当前密码不对照旧由登录锁定计数）。
- **控制台**：平台审计页的动作筛选里有「本人修改密码」，行上写明吊销了什么、正在运行的 Worker 不受影响。
- **升级影响**：没有需要手工执行的步骤。升级前做过的本人修改不会补记。
- **可选的观察（不是验收项）**：以后有人在控制台自己改了密码，「平台 → 平台审计」按「本人修改密码」筛得到一行，载荷里没有密码。不要为了核对专门改一次密码：改密码会吊销这个人的其他控制台会话、API key 和入口凭证。这一行由集成测试覆盖。
- **回滚**（见 §5，没有迁移）：只回退代码。回滚后本人修改又不写审计；已经写下的行留着。
- 下一次主机升级的提示要带上本节。

### 3.225 门工具结果给模型紧凑 JSON、按整项截断并写一行说明；Task 预算将尽时提醒 Worker 先上报（遗留 967 阶段 1，0.70.1 之后的下一版）

> 主机步骤：应用后；维护者本人：是

没有迁移。设计见 `docs/tool-result-and-budget-design-2026-11-27.md` §4.1、§4.2。

- **以前**：门工具的结果给模型的是带缩进的 JSON，超过 16,000 字符从头截断：列表断在一项中间，模型不知道一共几项、自己看到了几项。Worker 的 token 预算用完时 Task 直接是 `budget_exhausted`，已经查到的结论一条也没上报（v0.70.1 主机试验工作区实测：一次常规容器排查 34 秒耗尽预算）。
- **现在，工具结果**（入口、管理、Worker 三种模式同一个函数 `modes/tool-result.ts` `renderToolResult`）：
  - 给模型紧凑 JSON；放得下时原样给。
  - 放不下时只在 `data` 里面截，外层信封（`status`、`reason`、`outcomeInDoubt` 等）逐字保留：先把长字符串留头尾（尾部只留整行，名字被省略的值不会单独露在尾部里），再从最重的数组末尾去掉整项，结果确定；只有这样还放不下时才按字符截。
  - 末尾一行说明：截了哪些路径、各去掉几项，一句提醒，以及这个 Operation 能缩小范围的参数名。整段（JSON 加说明）在上限以内，所以存下的 16,000 字符预览就是模型看到的全文。上限仍是 16,000（`NEXTTIME_GATE_TOOL_RESULT_MAX_CHARS` 照旧能改）。
  - 控制台读新形状：工具调用行先显示说明、再把 JSON 缩进显示（结果框限高、框内滚动，说明放在最上面才不用滚到底）；动作结果从截短的预览里照旧读出状态、原因和 `outcomeInDoubt`。
- **现在，预算提醒**：Worker 自己按内核的计法累计这个 Task 已用的 token（`get_task` 的 `tokensUsed` 起算，每次模型调用的用量全计，压缩和缓存预热也计）。剩下的不到上一次调用花费的三倍时，每次调用末尾加一段固定提醒：现在就调 `report_result`，没来得及查的写进 `findings`。提醒放在最后，缓存断点留在历史上，带上提醒的那次调用照样读到上一次写下的缓存。没有预算的 Task、`get_task` 的数读不出来时不提醒。设计文档 I18 写明了 80% 提醒去哪、Worker 收到什么。
- **现在，缓存断点（Claude 5.x）**：pi-ai 给支持对话中途调 effort 的模型（目录里的 Claude 5.x）在请求末尾加一条空的 `system` effort 消息，挪断点的那一步以前只看最后一条，认不出前面的提醒或现场上下文更新，断点就留在它们上面，下一次调用读不到缓存。现在先跳过末尾这些空消息再找。入口、交互模式的现场上下文更新以前就有这个问题，一并修好。
- **代价**：截断多走一遍结果（只在超过上限时）；提醒每次调用多约 200 字符，只在预算将尽时出现。
- **升级影响**：没有需要手工执行的步骤，智能体镜像随正常升级更换。升级前存下的工具结果是旧的带缩进形状，控制台照旧读。
- **应用后核对（victor 手动）**：先确认 Worker 用的是本版镜像：「平台 → 运行层 → 镜像清单」里标着「当前」的那一行，「构建来源」和 apply 日志 `STEP runtime-image` 一行的 `from=` 相同（同一行的 `ext=` 是 platform-extension 包自己的版本号，不随发版变，看不出新旧）。不同说明活动镜像钉在了旧 tag 上，下面看到的还是旧行为，先把两处的值贴回来，不下结论。然后和 §3.223 的核对用同一次容器排查（设计 §7「主机」）：在试验工作区的「使用 → 对话」里让入口智能体做一次常规的容器排查（它派 ops-runner），再打开「使用 → 任务 → 这个任务」看两处：
  - 「Worker 报告的工具调用」里每一行的「结果」是缩进显示的 JSON；有超过上限的结果时，结果最上面一行写着截了哪些路径、各去掉几项和能缩小范围的参数名，下面空一行才是 JSON。
  - Task 的状态是 `completed`，不是 `budget_exhausted`；预算用到将尽时，`findings` 里写着没查完的部分。
  远程会话不做这一步，只把维护者贴回的结论记进验收。预算提醒何时出现、带不带数字由 `budget.test.ts` 与 `worker.test.ts` 覆盖，不需要为了核对专门把预算调小。
- **回滚**（见 §5，没有迁移）：只回退代码。回滚后又给模型带缩进的 JSON、从头截断，也不再提醒。升级期间存下的新形状工具结果，旧控制台读得出状态，读不出原因和 `outcomeInDoubt`（旧控制台只认带缩进的预览）。
- 下一次主机升级的提示要带上本节。

### 3.226 值不在上限内干净收尾，就从值起遮到行尾（类遗留 962，0.70.1 之后的下一版）

> 主机步骤：应用后；维护者本人：否

没有迁移。设计见 `docs/redaction-boundary-design-2026-11-27.md` §4.2、§4.3、§7（阶段 1b）。

- **以前漏在哪**：一个值读到哪里算完，由各条写法规则自己判断。规则没想到的写法就露出值的后半段，比如值里又起一对、收尾引号后面紧贴着字、转义的键后面跟裸值。以前每种写法补一条规则（§3.212–§3.221，948 是最后一条），类遗留 962 收了其中 11 条：927、933、935、936、940、941、942、949、950、951、958。
- **现在怎么读**：
  - **尾部检查 T**（`substrate/redaction/tail-check.ts`）：密钥名后面的值按几种形式之一读，即掩码、带引号、字符串里带转义引号、容器、JSON 标量或裸值。值要在 L（3,584）个字符以内收尾、里面不再起一对、后面跟着边界表允许的字，后面的文字才照常显示；不然就从值起到行尾遮成一个 `[redacted]`。T 只会多遮，不会让写法规则遮住的字露出来。
  - **合成**：写法规则先读一遍；T 读同一段，把它要遮的部分在规则留下的文字里遮掉；结果再由 T 读一遍。实时流按同样的步骤合成，每一步扣住自己还定不了的部分，合起来仍受 4,096 的扣留上限约束。实时流读扣住的文本时不再接上已放出的原文（以前接最后 8 个字符），因为被别的规则遮住的值后面，上文的原文会让名字不算名字。
  - **没收尾的字符串**（#1629 凭据席位）：JSON 文本在一个字符串里结束、后面又跟着原样换行时（遗留 967 之前的截法：按字数截断，再空一行写「省略了 N 个字符」），这个字符串以前整段解不开，里面的行按原文读，`\npassword=…` 认不出名字。现在没收尾的字符串在第一个原样控制字符处结束，前面解码后照常读，后面的说明按原文读。只在这个字符是原样换行、它前面也没有没收尾的私钥块时这样分开读（#1631 凭据席位）：名字和值隔着制表符、私钥块跨着换行时，分开读会让名字碰不到值、正文离开 BEGIN 行，这时整个字符串和上一版一样按原文读。今天截点后面都是原样换行，这一条不影响它们。截点落在带引号的值里面、引号到截点都没收尾时（`PGPASSWORD='FAKE…` 接截断说明），从引号遮到截点：这个字符串在截点后面没有东西，遮不到别的；引号没收尾、行却接着往下的照旧不当值读（遗留 923）。
  - **计数**：行尾遮的次数和被遮的字符数记成 `redactedTails`、`redactedTailChars`，只在大于 0 时出现。凡是已经记「遮了几个值」的地方都带上：派发参数的审计副本、工具调用记录（`ToolCallMessageContentSchema` 的两个可选字段）、消息内容、结果预览、Worker `report_tool_calls` 的审计、审批的 `credentialReview`、执行的 `resultRedaction`、事件日志行。
- **对比**（CI 小样本，每个生成器 2,000 行，种子 7、8；和 v0.70.1 比）：整段、实时流、存量、再读一遍都没有由遮变露的行。流与整段不同的行合计 17 行（v0.70.1 105 行），其中 14 行是超过扣留上限的长行，3 行是流比整段多遮。流比自己的整段多露的 0 行（v0.70.1 13 行）。旧截法的工具调用记录（下面「存量」）：改写改两次、改了却没多遮住值、改后仍露，三项都是 0 行。
- **代价**：
  - 多遮：仓库自己的文本（2,551 个文件、874,575 行，原样一遍、每行包成单行 JSON 再一遍）和 v0.70.1 比：原样 2,521 行（0.29%）多遮了 68,092 个字符，单行 JSON 2,641 行多遮了 79,469 个字符；两种都没有一行比 v0.70.1 露得多。多遮的多是测试和说明里的示例，比如 `GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}` 成了 `GH_TOKEN: [redacted]`，`admin_password=$(sudo cat …)` 成了 `admin_password=[redacted]`。
  - 耗时：日常文本（release.md、测试代码各约 10 万字符）整段 14–39 毫秒（v0.70.1 7–33），实时流 16 个字符一段 155–171 毫秒（v0.70.1 142–151），64 个字符一段 49–79 毫秒（v0.70.1 42–74）。对抗文本（20 万–80 万字符，重复的未收尾值、转义引号、嵌套容器）整段随长度线性增长，最多是 v0.70.1 的 2.4 倍；实时流按 7 个字符一段，10 万–40 万字符随长度线性增长，是 v0.70.1 的 1.0–1.25 倍。接近 L 的长值按 7 个字符一段读时每段都要重读扣住的值，两版都是每 10 万字符约 10 秒，这一版是 v0.70.1 的 1.2 倍。
  - 实时流在值没有收尾时扣住它，最多扣到 4,096 个字符，扣得比以前久一些：一个值要读到收尾或行尾才放出。
  - 图里的对象和事实属性也按这条规则读（`scrubGraphProperties`，图存储每次写对象和链接时都过它）：从门答复、Worker 结果、`assert_fact` 写下的属性，值没在上限内干净收尾的，也从值遮到行尾。内核席位按读法举的例子：容器的 `command` 是 `app --token=$(cat f) --port 80` 时，`--port 80` 也会被遮掉。方向是更安全，但世界模型里存下的事实会少一些内容；上面的多遮只量了仓库文本，没有量图。图写入今天不记被遮了几个值，T 的尾巴数也没地方看，要不要记等阶段 3 的覆盖检查一起定（内核席位评审 #1631）。
- **仍然露的**：
  - 名字紧跟在被遮的 key 后面、实时流切在名字和值之间时，转义引号的值（`\"a b\" c`）流露出转义引号和行尾，整段遮到行尾（遗留 920；值本身每个切点都遮住）。
  - 名字规则不认的名字（`passphrase` 一类）和 938、943 的键的写法，归阶段 2（名字文法）。
- **存量**：存量改写不带 T 读。和以前不同的只有上面「没收尾的字符串」的两处读法：字符串在第一个原样控制字符处结束（只认原样换行、前面没有没收尾的私钥块），截点处开引号的值遮到截点。两处都不是 T：前一处只定字符串在哪里结束，后一处只在已知的截点上收尾，都不往后读，所以不受设计 D3 管（D3 怕的是遮到行尾、把后面的说明和代码一起遮掉）。遗留 967 之前，pi 把长的工具结果按字数截断，截点常落在 JSON 字符串中间；工具调用记录（`toolCallRecords`）里这个字符串以前整段解不开，`\nPGPASSWORD=…` 里转义的字母和名字连成一个词，值留在了记录里。这次改写把它解码后按值规则读，截在带引号的值里的从引号遮到截点，漏着的值会被遮住，这些行算进 `toolCallRecords` 的 `rewritten` 数。改写的范围由验收的 `stored/records-…` 四组量过（`packages/kernel/test/redaction-fuzz/README.md`「工具调用记录」）：只改原来露着值的记录，改一次就停，不吃掉截断说明，改后不再露值；内核自己截的预览（先遮再截）不会被改。上一发布版已经遮了值、只剩一个开引号接截点的记录（`API_TOKEN="[redacted]` 后面就是截点）不改，仍算进下面的「收尾未证明」，里面没有值。清洗报告另计「收尾未证明」：在会改写或会计数的八类里，不带 T 读不变、带 T 读会多遮的行。它只计数，列出前几个 id，不改写任何行（设计 D3）。CLI 对每一行打一条 `tail-unproven <category> <id>`，汇总行和审计行带 `tailUnproven=`。这个数不是密钥的个数：多数是说明文字被读到行尾，原型上约 98%。
- **升级影响**：没有需要手工执行的步骤。`scripts/apply-release.sh` 照常在 `BACKUP_NOW` 之后跑清洗报告，`STEP raw-secret-scrub` 那一行末尾就是汇总行，现在多了 `tailUnproven=<n>`。审批时现场重算的疑似密钥（`findSuspectedSecrets`）也算进 T 遮的尾巴：以前规则没认出的写法，现在会让一个审批请求要求确认凭据（`credentialsReviewed`），值班的人会看到更多「请确认凭据」。只会更严；已有的请求不受影响（确认是布尔值，不比较个数）。
- **应用后核对**（执行会话做，只读）：从这次 apply 的日志里抄下 `STEP raw-secret-scrub` 行上的 `tailUnproven=` 数和 `rewritten=` 数，以及同一份 scrub 日志里汇总的各类行数（`toolCallRecords` 那一类单独写），写进升级报告。只写数字；`tail-unproven` 行里的 id 只记 `docs/private/`。设计 D3（存量改写用不用行尾遮）要看这个数再定。
- **回滚**（见 §5，没有迁移）：只回退代码，新写下的行里的 `redactedTails`、`redactedTailChars` 留着。旧版本读到这两个字段不会出错：结果的形状只在测试里校验（`KERNEL_VALIDATE_RESULTS`），控制台读工具调用记录时也不按严格形状解析。回滚后，规则没想到的写法又露出值的后半段。存量改写这一版只多改了旧截法的工具调用记录，被改写的行要找回原样只能从这次 apply 的 `BACKUP_NOW` 备份里取（§5）。
- 下一次主机升级的提示要带上本节。

### 3.227 Worker 知道它的事实能用哪些 LinkType（遗留 968，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。设计见 `docs/tool-result-and-budget-design-2026-11-27.md` §5。

- **以前**：Worker 写 `factsToAssert` 时从没被告知工作区的本体，只能猜 LinkType 的名字。`reject` 的工作区里每个猜错的都被拒，`warn` 的工作区里每个都计进 I-S5-1。被拒时只说「未声明的 LinkType」，不说这两种类型之间声明了哪些。
- **现在**：
  - `get_task` 给这个 Task 自己的 Worker 一份 `ontologyVocabulary`：已发布的 ObjectType 与它们的标识键、LinkType 的签名，去掉平台元本体（I16 先拒）。它自己的 Operation 读写的排在前面，其余按名字；最多 100 个类型、200 个 LinkType，其余计数。工作区没发布本体时是 `null`。评估运行的 Worker 不给：它的世界是套件的固定数据，与工作区隔开。
  - Worker 模式把它放进上下文、在相关事实前面，最多 4,000 字符：放得下就整行，放不下只写名字，再放不下只写个数。每个名字写成一行（控制字符和换行都换成空格），最多 120 字符；没有可写的 LinkType 时只说 `factsToAssert` 留空。相关事实也限 4,000 字符（整行，放不下的计数，后面的照样试）。
  - LinkType 未声明的拒绝带上这两种类型之间（两个方向）声明了的签名（`declaredBetween`，最多 20 条）：守卫的消息与 details、存下的拒绝、`report_result` 的回答里都有，Worker 模式在拒绝那一行显示。
  - `list_allowed_operations` 的规则抽成 `readAllowedOperations`，`get_task` 也读它。
- **代价**：`get_task` 多读一次已发布的本体（每个 Worker 一次）；上下文多至多 4,000 字符。
- **升级影响**：没有需要手工执行的步骤，内核与智能体镜像随正常升级更换。契约快照里 `get_task` 的回答多了 `ontologyVocabulary`，旧的智能体镜像不读它。
- **可选的观察（不是验收项）**：以后有人在试验工作区派会写事实的 Worker，Task 的工具调用里 `get_task` 的回答带 `ontologyVocabulary`，Worker 写出的 LinkType 是声明过的。不要为了核对专门派一次：要登录控制台、用主机的模型。`get_task` 给谁词汇、拒绝带 `declaredBetween` 由 `worker-result.integration.test.ts` 覆盖（评估运行不给由 `eval-runs.integration.test.ts` 覆盖），词汇的内容与上限由内核的 `vocabulary.test.ts` 覆盖，上下文里的三档与相关事实的上限由 platform-extension 的 `vocabulary.test.ts`、`worker.test.ts` 覆盖。
- **回滚**（见 §5，没有迁移）：只回退代码，Worker 又不知道本体。
- 下一次主机升级的提示要带上本节。

### 3.228 计划里的 `nested` 步骤被拒绝并说明原因，步骤的 Handle 不再带 `invoke_worker`（遗留 981 第 1 步，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。

- **以前**：计划步骤写了 `nested: true`，它的 Handle 就带上 `invoke_worker` / `find_workers`。但步骤的 Worker 跑在 worker 模式，那里只有 `report_result` 和门工具，没有这两个工具：步骤以为能起子 Worker，实际起不了，也没有任何地方说。
- **现在**：
  - 计划检查（`parsePlan`）遇到 `nested: true` 就拒绝，指出是哪一步、为什么、该怎么改（把工作写成计划的步骤）。提出目标、修订计划、确认目标、从 Procedure 生成计划都走这条检查；规划器的修订在上报时就被拒（`output.plan`），这一轮照常运行。`nested: false` 照常接受。
  - 步骤的 Handle 一律不带 `invoke_worker` / `find_workers`，不再看计划里写没写 `nested`。
  - `nested` 字段仍留在计划的 schema 里，存下的计划照常能读；控制台照常显示它。
- **对已有数据的影响**：
  - 还在运行、计划里写了 `nested: true` 的目标照常推进，只是它的下一次尝试拿到的 Handle 不带这两个能力（worker 模式本来就用不上）。
  - 写了 `nested: true`、还没确认的提案，确认时会被拒并说明原因，要改计划后再提。
  - 还在运行、计划里写了 `nested: true` 的目标，以后每次修订都会被拒，直到修订的计划里不再有 `nested: true`：还没结束的那一步，去掉 `nested` 重写（它被新写的这一步取代）；已经结束的那一步不能在原来的键下改，只能从计划里去掉（它作为历史留着），依赖它的步骤的 `dependsOn` 跟着改（内核席位，#1635）。
- **升级影响**：没有需要手工执行的步骤，内核镜像随正常升级更换。契约快照不变。
- **可选的观察（不是验收项）**：以后有人在试验工作区提的目标里某步写了 `nested: true`，提出时被拒，问题里写着这一步和原因。不要为了核对专门提一次。计划检查的拒绝由 `plan.test.ts` 覆盖，提出、确认已存的提案与规划器修订被拒由 `advancer.integration.test.ts`、`goal-planner.integration.test.ts` 覆盖。
- **回滚**（见 §5，没有迁移）：只回退代码，`nested` 又会被静默接受。
- 第 2 步（在 worker 模式接通 `invoke_worker`）挂起，等到有真实的嵌套需求时单独设计。
- 下一次主机升级的提示要带上本节。

### 3.229 Operation 行只能以草稿插入（遗留 484 第 2 步，core 0065，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

**迁移 core 0065**：在 `objects` 上加一个 AFTER INSERT 触发器 `objects_operation_insert_draft`，随正常升级自动执行，不动数据、不扫表，只看之后新插入的行。

- **以前**：Operation 行的更新由 core 0047 守着（状态只沿生命周期走，离开草稿后定义不变），插入却不检查。按身份写状态的 `setOperationStatusObject` 如果碰上一个不存在的身份，会插出一行只有 `status`、已经是 `published`（或 `deprecated`、`discarded`）的 Operation：没有定义，也没走过生命周期。产品路径都先读到行再写，所以今天没发生过，但数据库不拦。
- **现在**：新插入的 Operation 行只能是草稿（没有 `status`、或 JSON null，也算草稿，和所有读取方一致）；其余一律拒绝，整条插入不落库。工作区角色和登录角色都受约束。
  - 用 AFTER 而不是 BEFORE：图存储写对象用 `insert … on conflict do update`，BEFORE INSERT 在冲突改成更新时也会对拟插入的行触发，会误拒发布一个已存在的草稿；AFTER INSERT 只对真正插入的行触发，更新仍归 core 0047。
  - 不证明谁能发布：草稿翻成已发布仍是任何写入者都能走的一条边，由 `publish_operation` 决定谁可以。
- **对已有数据的影响**：没有。触发器不看已存在的行。
- **升级影响**：没有需要手工执行的步骤。产品路径（导入、提议、发布、弃用、丢弃、改说明、刷新治理字段）行为不变。
- **回滚**（见 §6 一行）：只需回退代码。上一版只插草稿，产品路径和测试夹具都是（遗留 484 第 1 步，#1287，v0.70.0 起）。要连 schema 一起撤：`drop trigger objects_operation_insert_draft on objects; drop function objects_operation_insert_draft();`，再删 `schema_migrations` 里 core 65 那一行。
- 下一次主机升级的提示要带上本节。

### 3.230 单独出现的 43 位 base64url 串不再当成平台 API key 遮住（遗留 906 第 2 步，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。

- **以前**：签发带 `ntk_` 前缀的 key 之前（§3.210），平台 API key 是裸的 43 个 base64url 字符。为了认出它，值规则里有一条只看形状的规则（§3.207）：单独出现、恰好 43 个字符、同时含大写、小写和数字（或 `-`、`_`）的串都算。base64url 编码的 32 字节值（SHA-256 摘要、JWK 公钥的 `x`）也是这个形状，一并被当成 key（§3.207 接受的过度脱敏）。
- **现在**：这条规则不再遮、不再拒、不再记。带 `ntk_` 前缀的 key 照旧遮住、照旧拒收（§3.210）。具体是：
  - 所有遮蔽处（对话实时流与工具调用记录、落库的回复、审计参数副本、Worker 报告、图谱写入）把这种串原样留下。
  - 观察类调用的参数里出现时不再记进 `credentialReview`。
  - 用完整规则拒收的自由文本（签发 Handle 的备注、目标陈述与修订原因、验收备注、门的操作说明、评测的名字与说明等，400 `credentials_in_text`）和门地址（400 `credentials_in_connection_params`）不再因这种串拒收；门的展示副本也不再遮它。
  - 下限（§3.219）照 v0.70.0 的规则读每段文本时，按名单跳过 v0.70.0 的这一条（`FLOOR_EXCEPTIONS`）。名单只有这一条，测试钉住：以后往下限里加例外，要明确改这个测试，评审时看得到。下限的其余规则一条不少，冻结的 `secret-values-v0.70.0.ts` 一个字节不动。
  - 脱敏验收（CI 的 `redaction`，I-R1「不比上一版多露」）和上一发布版比时，上一版也按同一名单去掉这一条再读（它自己的规则表和它的下限里各一条，`withoutFloorExceptions`），其余照旧按 0 卡。CI 样本里上一版只靠这条遮住的有 3 行（`design/keys` 两行、`credentials/g100soup` 一行，都是假值恰好连成 43 个字符），本版露出。
  - 只读的识别留着：升级清洗的 `liveApiKeys` 比对照旧按两种格式找库里仍有效的 key（§3.208），`turnReportKeyShapes`、`decisionKeyShapes`、`toolCallRecordKeyShapes` 照旧数这种形状（只计数、不改写）。这条规则从此只用来比对和计数，不遮任何东西。
- **为什么现在可以**：§3.210 第 2 步的开启条件是主机上不再有仍有效的旧格式 key。主机 2026-11-27 升到 v0.70.1 时，旧格式 key 4 把全部轮换（维护者本人那一把由他改密码清掉），存量清洗的 `liveApiKeys` 为 0，两次复跑也是 0（`host-upgrades/2026-11-27-v0.63.0-to-v0.70.1.md`）。
- **前提**：别的安装先按 §3.210 第 2 步把旧格式 key 全部轮换或停用，存量清洗的 `liveApiKeys` 为 0，再升到本版。没轮换就升，仍有效的旧格式 key 贴进对话、备注或调用参数时不会被遮住、也不会被拒收。本版的存量清洗照旧列出库里存着的仍有效 key（两种格式），清单不为空就先轮换。
- **升级影响**：没有需要手工执行的步骤。存量清洗的只计数类别里，用完整规则判断的那几类（任务输入、门地址、Fact 和 Object 的属性、`auditResults`、`auditPayloads`、`gateCallObservations`）不再因为这种形状计入，计数可能比上次升级少；`*KeyShapes` 三类和 `liveApiKeys` 不变。以前已经遮住、落了库的值不会恢复。
- **回滚**（见 §5，没有迁移）：只回退代码。回到上一版后，这种串又被遮住、拒收和记录；本版期间原样写下的摘要和公钥留在库里，上一版的存量清洗照旧只计数、不改写它们（§3.207）。
- 下一次主机升级的提示要带上本节。

### 3.231 签发 `ntk_` 前缀之前的平台 API key 不再能认证（0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。

- **以前**：`ntk_` 前缀之前签的 key（裸的 43 个 base64url 字符，§3.210）照旧能认证：库里只存 key 的哈希，按哈希查不看 key 长什么样。§3.230 不再遮这种形状以后，「别的安装先把旧格式 key 全部轮换或停用」只是手册里的前提：没做就升，仍有效的旧格式 key 贴进对话、备注或调用参数时不会被遮住，看到的人拿去照样能用。
- **现在**：只有 `ntk_` 加 43 个 base64url 字符的 key 能认证，之前签的一律不查库、回 401。具体是：
  - 所有拿 API key 认证的入口走同一个检查（`application/gateway/auth.ts` 的 `isPlatformApiKeyShape`，在 `lookupPrincipalByApiKey` 里）：带 `Authorization: Bearer` 的每条路由（`/api/cap/*`、`/ws`、Explorer 的接口），控制台的「绑定 API key」（`/api/auth/bind-api-key`），和用 key 认领登录名（`/api/auth/claim`）。
  - 回答说明原因：`/api/cap/*` 回 401 `unauthorized`，绑定回 401 `invalid_api_key`，认领回 401 `unauthorized`，消息都是同一句（`RETIRED_API_KEY_MESSAGE`：这种 key 已不能用，服务账号的 key 由 owner 轮换，人用密码登录、可由平台管理员重置）。错误码不变，不加新码。`/ws` 和 Explorer 照旧只回通用的 401。不认识的 key（任何别的形状、没签过的新格式）照旧只回 `unauthorized`。只看形状、不查库，所以这句话不透露一把旧 key 有没有签过。内核日志里这次拒绝的 `causeName` 是 `RetiredApiKeyFormat`。
  - 按哈希查 Principal 的函数不再导出。生产代码里每一处 `hashApiKey` 调用和用途由测试钉住（`api-key-shape.guard.test.ts`：认证 2 处、签发 4 处、存量清洗的 `liveApiKeys` 比对 1 处），以后新加一处要改这张表，评审时看得到。
  - 能认证的 key 一定会被遮住：测试钉住形状检查接受的 key 在完整规则和高置信规则下都被遮（`auth.test.ts`）。
  - 存量清洗的 `liveApiKeys` 照旧按两种格式找库里仍有效的 key（§3.208）：它只比对、计数，不认证任何调用方。
- **为什么**：§3.230 的前提从靠人轮换变成系统约束。旧格式 key 即使没轮换、贴出去没被遮住，也不能再用。
- **对主机**：2026-11-27 起主机上已没有仍有效的旧格式 key（§3.230「为什么现在可以」），升级不影响任何调用方。
- **对别的安装**：升级后旧格式 key 立即失效，用它的服务账号或集成收到 401。
  - 升级前照 §3.210 第 2 步（`docs/archive/release-host-steps-3.133-3.220.md`）处理：服务凭证由 owner 在控制台轮换或停用；人由本人改一次密码，或由平台管理员重置。
  - 只有 v0.70.0 起签发的 key 带前缀。还在 v0.70.0 之前版本上的安装，升级前在原版本上轮换，得到的仍是旧格式 key，这一步做不到。两种做法选一种：
    1. 先升到 v0.70.1，在 v0.70.1 上照上一条轮换完，再升本版。
    2. 直接升本版，接受从升级到轮换完成之间，这些服务凭证调用回 401。升级后在控制台轮换，新 key 带前缀，立即能用。
  - 升级后才发现的也不会被锁在外面：
    - 人不靠 API key 登录控制台，用密码登录。owner 照样能在控制台轮换服务凭证。
    - 还没设过密码的人，由平台管理员重置密码。旧 key 不能再用来认领登录名。
    - 平台管理员自己也没设过密码时，维护者本人在主机上用 CLI 设一个：`bootstrap.js set-password --login <login> [--temporary]`，密码从 stdin 读，完整命令见 `host-bootstrap.md`「首次登录」的 CLI 兜底。
- **升级影响**：主机没有需要手工执行的步骤；别的安装的轮换见上一条。
- **可选的观察（不是验收项）**：升级后拿一把旧格式 key 调任一 `/api/cap/*` 接口应回 401 和上面那句消息，新格式 key 照常。覆盖它的测试是 `auth.test.ts`、`resolve-caller.test.ts`、`auth-routes.integration.test.ts`、`api-key-shape.guard.test.ts`，主机上不必做。
- **回滚**（见 §5，没有迁移）：只回退代码。回到上一版后，库里还存着哈希的旧格式 key 又能认证；本版期间新签的 key 带前缀，上一版照常认。
- 下一次主机升级的提示要带上本节。

### 3.232 登录和身份路由写的审计行记成「经由：本人」（遗留 977，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。

- **以前**：审计行的「经由」（`acting_through`）只在三处设置：能力调用、后台循环、审批排空。控制台的登录和身份路由不在其中，所以用 key 认领登录（`user.identity_claimed`）、把 key 绑到自己的账号（`principal.user_rebound`）、自己改密码（`user.password_changed`，§3.224）写的平台审计行「经由」为空：按「经由：本人」筛时找不到它们，而管理员替人重置密码（`reset_user_password`，一次能力调用）记的是「本人」。
- **现在**：登录和身份路由是第四处。每条路由都在「本人」里跑（`interfaces/http/auth-routes.ts` 的 `personRoutes`），这三种行记成 `person`，不带会话 id，和本人从自己的会话发的能力调用一样。守卫（`acting-context.test.ts`）放行这一处，并检查这个文件只经 `personRoutes` 注册路由，新加的路由也在里面。
  - 仍然为空的：llm-proxy 的管理员报告、运维 CLI 写的行，以及这一列出现之前的行。
- **对已有数据的影响**：不回填。升级前写下的这三种行仍为空，控制台照旧显示「未记录」。
- **升级影响**：没有需要手工执行的步骤，内核镜像随正常升级更换。契约快照不变（只改了 `AUDIT_ACTING_THROUGH_VALUES` 的注释）。
- **可选的观察（不是验收项）**：以后有人自己改密码，平台审计里这一行的「经由」是「本人」，按「经由：本人」筛能找到。由 `auth-routes.integration.test.ts`（三种行都断言 `acting_through = person`）和 `acting-context.test.ts`（守卫）覆盖，不要为了核对专门改密码。
- **回滚**（见 §5，没有迁移）：只回退代码，这三种行又不记「经由」；本版期间写下的 `person` 留着，上一版照常读。
- 下一次主机升级的提示要带上本节。

### 3.233 不带引号的名字也按字段规则认（脱敏阶段 2 第一项，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。设计见 `docs/redaction-boundary-design-2026-11-27.md` §4.2「名字怎么认」、§7 阶段 2、I-R4。

- **以前**：尾部检查 T（§3.226）认名字分两种。
  - 名字带引号时，字段规则（`namesASecretField`，控制台和结构化副本按它遮）或值规则（`namesASecretValue`）认一个就算。
  - 不带引号时只用值规则，它只认最后一个词是 `password`、`token`、`secret` 一类的名字。
  - 所以只有字段规则认得的名字，不带引号写时值整段原样（设计 §1.4「词表缺的名字」），例如 `passphrase: …`、`password_confirmation=…`、`secret_key_base: …`、`api_key_v2=…`、`tokenValue: …`、`--passphrase …`。同一个值写成 `"passphrase": "…"` 却会被遮。
- **现在**：
  - T 认名字只用一个函数，`tail-check.ts` 的 `namesASecretInText`：字段规则或值规则认一个就算，带不带引号、是不是 `--flag` 都一样。整段的 T 和实时流的扣留（`secret-stream.ts` 的 `secretNameStart`）都调它。清洗报告的「收尾未证明」带 T 读，也就用它。
  - 字段规则不把布尔值和 `null` 当密钥，T 现在也一样：不带引号的 `true`、`false`、`null` 不遮，`passwordRequired: true` 照常显示，和结构化副本一致。数字照字段规则算值，会遮。值规则认的名字后面的照旧由值规则遮，`token: true` 仍是 `token: [redacted]`。
  - 写法规则各自的认法不变。
- **语料**：真实格式语料加了 `formats/field-names`。
  - 它每行从七种格式（`.env`、YAML、INI、JSON、写在字符串里的 JSON、shell、`=>`）里挑一种。
  - 名字换成只有字段规则认得的 8 个：`passphrase`、`key_passphrase`、`password_confirmation`、`password2`、`db_password_old`、`secret_key_base`、`api_key_live`、`token_value`。四种写法（原样、全大写、`-` 连接、驼峰）都用。
  - CI 小样本 4,000 行里露值的行：v0.70.1 为 2,302 行，改规则前的 main 为 1,828 行，本版为 0 行（`corpus-baseline.json`）。
- **对比**（CI 小样本，每个生成器 2,000 行，种子 7、8，共 176,028 行；和 v0.70.1 比）：
  - 整段、实时流、存量、再读一遍都没有由遮变露的行。
  - 露值的行合计 8,721 行：改规则前的 main 为 12,762 行，v0.70.1 为 66,424 行。没有一个生成器比 main 多。（#1647 合入时这里写的是 172,028 行和 8,520、12,107、64,127，漏算了 `design/valueName` 两颗种子，§3.234 更正。）
  - 流与整段不同的行和基线一样（`stream-baseline.json` 没变）。
  - 新变异补丁 `tail-bare-names-value-rule-only`（T 认名字回到以前，不带引号时只用值规则）让验收失败。
  - 流的扣留改回以前的认法，验收量不到：它只在名字紧贴遮住的 key 时改变输出（遗留 920 的形状），由 `secret-stream.test.ts` 的单测钉住，没有做成变异补丁（`test/redaction-fuzz/README.md` §变异）。
- **代价**：
  - 多遮：仓库自己的文本（2,530 个文件、873,795 行）和改规则前的 main 比。
    - 原样读一遍，1,877 行（0.21%）多遮了 27,768 个字符；每行包成单行 JSON 再读一遍，1,946 行多遮了 26,373 个字符。
    - 两种都没有一行比 main 露得多。这些行切成两段流过，和整段一样。
    - 量级低于 §3.226（2,521 行，68,092 个字符）。
  - 多遮的几乎都是这个仓库自己的字段名，例如：
    - `handle: string,` 成了 `handle: [redacted]`；
    - `credentialMode`、`suspectedSecretValues`、`tokensUsed`、`apiKeyEnv`、`api_key_hash` 后面的值也被遮。
    - 这些字段在控制台和结构化副本里本来就按字段规则遮；现在文本里也一样。要放宽，改的是共用的字段规则（`packages/shared` 的 `namesASecretField`，控制台跟着它），不在文本里另立一条规则。
  - 耗时：日常文本（release.md、测试代码各约 10 万字符）整段和实时流的耗时，和改规则前在测量噪声内。
- **仍然露的**：
  - 两条规则都不认的名字，例如 `pwd`、连接串里的 `Pwd=`，归阶段 2 的「连接串」一项。
  - 938、943 的键的写法；XML 元素与属性；命令行惯用法。
  - §3.226「仍然露的」两条变了：
    - `passphrase` 一类的名字现在会遮。
    - 遗留 920 收窄。名字紧跟在被遮的 key 后面时，key 的词连着名字本身就被字段规则认作名字，实时流每个切点都和整段一样。还剩 `Cookie`、`Authorization` 头紧跟在 key 后面、值是转义引号的一例：值遮住，但整段读第二遍会多遮，不是不动点（单测钉住）。
- **升级影响**：没有需要手工执行的步骤。
  - §3.226 应用后核对要抄的 `tailUnproven=` 数会算上这类名字：库里以前存下的 `passphrase: …` 一类原样值，带 T 读会多遮，算进「收尾未证明」。存量照旧只计数、不改写（设计 D3）。
  - 审批时现场重算的疑似密钥（`findSuspectedSecrets`）也会算上这类名字下的值，「请确认凭据」会多一些。
- **回滚**（见 §5，没有迁移）：只回退代码。回滚后，这类名字不带引号写时值又原样显示。
- 下一次主机升级的提示要带上本节。

### 3.234 带引号的键整个算一个名字，转义在内（脱敏阶段 2 第二项，遗留 938、943，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。设计见 `docs/redaction-boundary-design-2026-11-27.md` §4.2「名字怎么认」、§7 阶段 2。

- **以前**：尾部检查 T（§3.226）认带引号的键，只读键里最后一段名字字符。
  - 编码器把多于一个名字的键写成带转义的样子：Windows 路径与注册表键的 `\\`（`"db_password\\v2"`、`"HKLM\\SOFTWARE\\App\\Password\\old"`），PHP 的 `json_encode` 把 `/` 写成 `\/`（`"oauth\/token\/v2"`），Python 的 `json.dumps` 把非 ASCII 写成 `\uXXXX`（`"access_token（旧）"`）；写在字符串里时每个转义再转义一层。
  - T 读到的只是 `v2`、`uff09` 这一段，认不出是密钥的名字；写法规则 `JSON_SECRET_PAIR` 的键不许反斜杠。值整段原样（遗留 943：`{"password\\k": "<密钥>"}`）。
- **现在**：
  - T 的名字多了一种形式：带引号的键整个读，转义在内。键至多 128 个字符，里面没有引号、空白、`:`、`=`，两边的引号带同样多的反斜杠，所以一个名字不会跨过一对。分隔符和以前一样（`:` `=` `=>` `:=`，两边各至多 8 个空白）。
  - 判断仍是同一个函数 `namesASecretInText`：键整个，或者它最后一段名字字符（以前的读法），有一个认就算。所以以前认的照认，例如 `"session\\handle"` 靠 `handle`。
  - 整段的 T、实时流、清洗报告的「收尾未证明」都走这一处。名字到分隔符的最远距离没有变（152 个字符），流的扣留不用改。
  - 引号不配对的键（遗留 938 的 `API_KEY="password\" = \"<密钥>`）在 §3.226 之后已经遮住，这次只钉成用例。
  - 收尾引号前的反斜杠比开头多的键（`"session\\handle\": …`），整个读时带着多出的反斜杠，键最后一段名字在这些反斜杠前面读。所以 `handle` 这类只在单独出现时才算的名字照旧认：改规则前靠第二种形式在 `handle\"` 处认（内核席位评审时测出这一处，单测扫了 4,320 种引号、键、分隔符与值的组合）。
- **语料**：真实格式语料加了 `formats/key-spellings`。
  - 它写 JSON 对象，密钥的键照上面四种写法拼（路径、Windows 路径与注册表键、名字后面跟 `\\v2` 一类、非 ASCII），一半把 `/` 写成 `\/`；有美化的、紧凑的、写在字符串里的；另有四分之一的行是引号不配对的键，其中也有只靠最后一段名字认的键（`session\handle`、`oauth/handle`、`HKLM\App\handle`，解码后的样子）。
  - `harness.test.ts` 核对每个拼出来的键，解码后字段规则都认；只靠最后一段认的那几个，整个键两条规则都不认，最后一段字段规则认。
  - 第一个 commit 先按改规则前的代码写了基线：CI 小样本 4,000 行里露值的 1,325 行（v0.70.1 为 2,368 行）。引号不配对的行加了只靠最后一段认的键以后，改规则前仍是 1,325 行（这些行改规则前已经遮住），v0.70.1 为 2,482 行。本版为 0 行（`corpus-baseline.json`）。
- **对比**（CI 小样本，每个生成器 2,000 行，种子 7、8，共 180,028 行；和 v0.70.1 比）：
  - 整段、实时流、存量、再读一遍都没有由遮变露的行。
  - 露值的行合计 8,630 行：改规则前为 10,046 行（不算新生成器为 8,721 行），v0.70.1 为 68,906 行。没有一个生成器比改规则前多；`credentials/escjson`、`credentials/plainjson`、`author/pjson`、`kernel/kv4` 等几组少了。
  - 流与整段不同的行和基线一样：`stream-baseline.json` 只多了新生成器的一项，0 行。
  - 同一小样本、同一套核对，再和改规则前的代码（#1647 合入后的 main）比：整段、实时流、存量、再读一遍也都没有由遮变露的行。
  - 新变异补丁 `tail-quoted-key-last-run-only`（读整个键时又只认最后一段）和 `tail-key-last-run-at-end`（键末尾多出的反斜杠前那段又认不出）都让验收失败；`tail-bare-names-value-rule-only` 按新代码重做，照样让验收失败。
- **代价**：
  - 多遮：仓库自己的文本（2,571 个文件、881,365 行，含本节的单测和说明）和改规则前比。
    - 原样读一遍，24 行多遮了 272 个字符；每行包成单行 JSON 再读一遍，46 行多遮了 430 个字符。
    - 两种都没有一行比改规则前露得多。这些行切成两段流过，和整段一样。
    - 多遮的都在脱敏的测试和文档里：本节的单测 `quoted-keys.test.ts` 自己的例子（原样 13 行，包成 JSON 19 行）；STATUS、归档与本节里遗留 943 的例子（现在遮了）；测试里以 `_` 开头的键 `"_password"`（以前第二种形式认不出以 `_` 开头的键）；包成 JSON 时 `stream-baseline.json` 的 `"credentials/escjson": {` 一类（键里带 `credential`，字段规则认；`"credentials": {` 以前就这样）。
  - 耗时：日常文本（release.md、测试代码各约 10 万字符）整段和实时流的耗时，和改规则前在测量噪声内。最坏的是满篇带反斜杠的转义引号（`\\\\\\\"x\\\\\\\" ` 重复），整段和实时流都慢约 1.4 倍；文本长 1、2、4 倍时耗时也是 1、2、4 倍左右，仍是线性。
- **仍然露的**：
  - 键里用 `\u` 转义写的 ASCII 字母（`"password"`）按原文读时不认（常见的编码器不这样写，单测钉住）。
  - 两条规则都不认的名字；XML 元素与属性；连接串；命令行惯用法（阶段 2 的后几项）。
  - 遗留 938 的另一半，本体名字在发布时的文法，不在这一项，单独做（§3.235）。
- **§3.233 的更正**：§3.233「对比」里的总行数写成了 172,028 行，露值的合计写成了 8,520、12,107、64,127 行，都漏算了 `design/valueName` 两颗种子（4,000 行），应为 176,028 行与 8,721、12,762、66,424 行（那里已改，和 CI `redaction` 作业在 #1647 合入前的日志一致）；结论不变，`design/valueName` 从 655 行降到 201 行。
- **升级影响**：没有需要手工执行的步骤。§3.226 应用后核对要抄的 `tailUnproven=` 数会算上这类键：库里以前存下的这类键后的原样值，带 T 读会算进「收尾未证明」。存量照旧只计数、不改写（设计 D3）。审批时现场重算的疑似密钥（`findSuspectedSecrets`）也会算上这类键下的值。
- **回滚**（见 §5，没有迁移）：只回退代码。回滚后，这类键后的值又原样显示。
- 下一次主机升级的提示要带上本节。

### 3.235 本体的新名字要是一行看得见的字（遗留 938 的另一半，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。内核席位在 #1633 评审时提的建议。

- **以前**：
  - 本体的 ObjectType、LinkType、ActionType 的名字，以及 ObjectType 的标识键，只要求不是空串（`OntologyDefinitionSchema` 的 `min(1)`）。
  - 名字里可以有换行、零宽字符、改变显示方向的字符，也可以全是空白；ObjectType 也可以叫 `*`，而 LinkType 的两端把 `*` 读成任意 ObjectType。
  - 这些名字显示在控制台里，也一个一行写进 Worker 的上下文（§3.227 的 `ontologyVocabulary`）。带换行的名字能在上下文里造出一段像说明的文字（#1633 评审时 pi 席位实测）。§3.227 已经在写进上下文时把这类字符换成空格，这一节在写入本体时就拦住。
- **现在**：
  - 新名字要满足 Operation 名字的字符规则（遗留 232）：不能全是空白；不能带控制字符、格式字符（零宽、方向覆盖等）、孤立代理项、行分隔符、段分隔符。ObjectType 不能叫 `*`。
  - 字符规则只有一份：`@nexttime/shared` 的 `nameCharacterProblem`，`operationNameProblem` 也用它。中文、空格、标点照常可用。
  - LinkType 的 `domain`、`range` 不单独查：它们只能写 `*` 或已声明的 ObjectType（遗留 303），跟着 ObjectType 的名字走。
  - 长度仍是遗留 309 的上限，只在提议时查，这一节没改。
  - 「新」指这个工作区没有在同一个位置发布过这个名字：类型名按种类算，标识键按它所属的 ObjectType 算。现在发布的、被后来的版本替换的、已退役的版本里有的名字，都算发布过，照常可用。所以一个家族的下一版可以沿用旧名字，回滚到旧版本也不会因为名字被拦。遗留 309 的长度上限改用同一个「发布过」的读法（以前只看各家族现在发布的版本）。
  - 提议时查（`propose_ontology_change`），发布时再查一遍（`assertOntologyPublishable`，所有发布路径：`publish_ontology_version`、包和模块的安装、ChangePlan 的审查）。所以规则出来之前存下的草稿，发布时也会被拦。
  - 拒绝是 400 `invalid_ontology_name`，`details.problems` 给每个名字的路径（`change.objectTypes.0.name`、`objectTypes.1.identityKey.0` 等）和问题（`empty`、`invisible_or_control_characters`、`reserved`），不回显名字本身；什么都不写。WebSocket 上是 `INVALID_PARAMS`。
  - 仓库自带的本体（platform-meta、ops-assets v1 与 v2）都满足规则，单测逐个核对。
- **仍然**：已经发布的名字不改写，也不计数；存量要不要处理另开一项（遗留 938 的记录）。
- **升级影响**：没有需要手工执行的步骤。升级前存下、名字不合规则的草稿，发布时会被拒绝，按提示改名后重新提议；用 API 提议这种名字会收到 400。
- **回滚**（见 §5，没有迁移）：只回退代码。回滚后又能提议和发布这类名字。

### 3.236 尾部检查从值规则认名字的地方认名字（遗留 990，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。凭据席位在 #1639 评审时测出（遗留 990），它是遗留 919 第 2 步（去掉存量修复 `repairSplitQuotedMasks`）的开启条件之一。设计见 `docs/redaction-boundary-design-2026-11-27.md` §4.2「名字怎么认」。

- **以前**：
  - 值规则（`SECRET_NAME_AND_SEPARATOR`）认 `--flag` 时，前面只要不是 flag 自己的字符（字母、数字、`-`）就起，所以 `.--password x`、`_--token=x` 也认；认大写的环境变量名、紧挨着 `=` 时，前面只要不是它自己的字符（字母、数字、`_`）就起，所以 `.DB_PASSWORD=x`、`-API_TOKEN=x` 也认。
  - 尾部检查 T（§3.226）的名字只在前面不是名字字符（字母、数字、`_`、`.`、`-`）时起，这两处都不起。
  - 值规则在那里遮了值，它读的裸值停在引号处；T 不知道前面有名字，没人接着往后读，值剩下的部分原样留着，样子正是存量修复读的「遮罩、引号、值、`\"`」：`.--password x"<密钥>\"` 写成 `.--password [redacted]"<密钥>\"`。整段和实时流都是这样。v0.70.1 也有，不是回归。
- **现在**：
  - T 的名字从值规则起名字的地方起：`--flag` 前面不是 flag 自己的字符就起；大写的环境变量名紧挨着 `=` 时，前面不是它自己的字符就起。其余的名字和带引号的键照旧。
  - 判断、分隔符、名字到分隔符的最远距离（152 个字符）都没有变。
  - 流的扣留改了一处（内核席位评审 #1650）：一个名字正好结束在已到文字的末尾时，从它和「末尾往前 152 个字符」里早的那个接着读，不早于已经读过的地方。`--flag` 在 `.`、`_` 后面也起以后，`a.--password ` 在 `=` 到来之前就是一个名字；`=` 来了以后整段认的是从 `a` 起的 `a.--password = `。以前流只从 `--password` 接着读，认不出这个更长的名字，在 `=` 之前截开的流和整段不同，有时露值。
  - 上面那行写成 `.--password [redacted]`。
- **核对**（`name-starts.test.ts` 是单测）：
  - 凭据席位探针的四行，加上同样起点的 `_--`、`.--api-key`、`-API_TOKEN=`、`.DB_PASSWORD=`，整段和流在每个切点都遮住，再读一遍不变。
  - 每个可打印 ASCII 字符放在 8 种名字前面，配 3 种停在引号处的值，加不加前缀 `say `，共 4,512 行：改前 48 行在修复读的样子里露值，改后 0 行；流与整段不同的都是 0 行。单测里同样的扫描（6 种名字）断言 0 行，并核对它至少读了 1,000 行。
  - 凭据席位的量法（种子 101、102，每个生成器 4,000 行）：本版写下这个形状、里面还有值的从 4 行降到 0 行；本版写下的比 v0.70.1 写下再经它的存量修复多露的从 5 行降到 0 行。
  - 内核席位评审 #1650 的切点：名字字符、`.` 或 `_`、`--flag`、空白与分隔符、值，前面加引号、`\"` 或前缀，名字字符最长 140 个，分隔符前最多 9 个空白，值里再接名字。在每个两段切点和逐字比流与整段：改前在其中 22,680 行上有 11,634 处不同（4,200 处流露值、整段不露），改后 36,288 行 0 处。单测里同样形状的 576 行断言每个切点、逐字都和整段相同，再读一遍不变。
- **对比**（CI 小样本，每个生成器 2,000 行，种子 7、8，共 184,028 行，含新生成器 `author/starts`；和 v0.70.1 比）：
  - 整段、实时流、存量、再读一遍都没有由遮变露的行。
  - 不算 `author/starts`，露值的行合计 8,387 行：改前 8,630 行，v0.70.1 为 68,906 行。`author/starts` 露值 582、621 行，v0.70.1 为 1,176、1,150 行。剩下露的每处 v0.70.1 也露：不算密钥名的 `--note`（846 处）；值里有空白时空白后面的部分（289 处）；`--flag` 和 `=`、`:` 之间有空白、而前面那串字符起不了名字（以数字开头或紧跟在 `.` 后面，`0_--token : <密钥>`）时，值规则和 T 都把 `=`、`:` 读成值（237 处）。最后这种不带那串字符时（`--token = <密钥>`）也一样，另登记，不在这一项。少了的是 `author/keys`（137、146 行降到 94、101 行）、`author/mix`（227、222 行降到 170、169 行）、`credentials/quotes`（75、91 行降到 51、71 行）和 `credentials/g100soupjson` 的 1 行。
  - 流与整段不同的行从 17 行降到 14 行，`stream-baseline.json` 跟着降。少的是 `author/keys` 1 行、`author/mix` 2 行：名字前面是 `.`（`.--token`、`.…_TOKEN=`），流以前比整段多遮，整段现在也读到行尾。剩下 14 行都是 `long/` 里超过扣留上限的长行。`author/starts` 两个种子都是 0 行（加了一行基线）。
  - 本版写下的文本，存量改写还会改的从 47 行降到 9 行；再读一遍会变的从 2 行降到 0 行。
  - 同一小样本、同一套核对，再和改前的代码（#1648 的头）比：整段、实时流、存量、再读一遍也都没有由遮变露的行。
  - 新变异补丁 `tail-name-starts-own-chars`（名字又只在前面不是名字字符时起）让验收失败：`author/keys`、`author/mix` 里流与整段不同的行多于 `stream-baseline.json`。
  - 新变异补丁 `tail-pending-from-match`（流又只从结束在末尾的那个名字接着读）让验收失败：`author/starts` 里流与整段不同的 405、398 行，其中流比整段多露的 232、220 行。
  - 其余 14 个补丁照样让验收失败（尾部检查与流扣名字的 5 个按本版代码重跑过）。
- **代价**：
  - 多遮：仓库自己的文本（2,575 个文件、882,290 行，含本节的单测和说明）和改前的代码比。
    - 原样读一遍，35 行多遮了 719 个字符；每行包成单行 JSON 再读一遍，31 行多遮了 746 个字符。两种都没有一行比改前露得多。
    - 多遮的都是名字前面是 `.`、`_`、`-` 的例子，值规则本来在那里认名字、遮了引号前的值，T 现在把引号后面的也遮了：本节的单测 `name-starts.test.ts`、`secret-stream.test.ts`、`secret-values.test.ts` 与 `secret-values-v0.70.0.test.ts`、语料生成器 `author.ts` 里的例子，STATUS、归档、设计文档与本节里遗留 990 的例子，`tail-check.ts` 的注释。
  - 耗时：日常文本（release.md、测试代码各 10 万字符）整段慢约 13%（26 对 23 毫秒、16 对 14 毫秒），实时流在测量噪声内。对抗输入里最慢的是满篇 `.-.-A=`，每个 `-` 和字母都要试名字的几种起点，整段慢约 1.5 倍（80 万字符 172 对 117 毫秒）；文本长 1、2、4 倍时耗时也是 1、2、4 倍左右，仍是线性。名字的正则前面加了只看一个字符的前置判断（名字只能以 `-`、字母、反斜杠或引号开头），别的位置不再试回看；没有它时日常文本整段慢约 15%。流的扣留改了以后（内核席位评审 #1650）再量一次：整段 24 对 22、13 对 12 毫秒；16 个字符一段的流两次量的方向相反（上一个 head 152 对 201 毫秒，这次 177 对 150 毫秒），64、4,096 个字符一段相差在 6% 以内，都按噪声算。满篇 `a.--password `（每 16 个字符的一段常常正好结束在一个名字上）20 万字符：流 16 个字符一段 166 对 154 毫秒、7 个字符一段 356 对 378 毫秒；整段 80 万字符 308 对 299 毫秒，仍是线性。
- **仍然露的**：
  - CI 小样本里还有 1 行（`credentials/plainjson`，种子 8），本版写下这个形状、里面有值，比 v0.70.1 写下再经存量修复多露。它是另一类：值里有空白，`_password = x <密钥>\"` 里规则只读到 `x`，后面的密钥前面没有名字；它前面的引号按「外层字符串的收尾」读（§4.2，行里先开过这样一个字符串），所以 T 判为干净收尾。存量修复靠形状把这一段整个遮掉，碰巧遮住了它。同一行里另一个前面没有分隔符的密钥，哪一版、修不修都露着。
  - 写入时把这个形状一律遮掉，会把 `-e "PW_TOKEN=[redacted]" img \"x\"` 这类没有值的行也遮掉：存量修复就是分不清这两种，升级时把这类行改写一次、丢掉 `img` 一类文字（`SPLIT_QUOTED_MASK` 的注释）。这一项不这样做。
- **升级影响**：没有需要手工执行的步骤。§3.226 应用后核对要抄的 `tailUnproven=` 数会算上这类名字：库里以前存下的这类名字后的原样值，带 T 读会算进「收尾未证明」。存量照旧只计数、不改写（设计 D3）。审批时现场重算的疑似密钥（`findSuspectedSecrets`）也会算上这类名字下的值。
- **遗留 919 第 2 步**：开启条件 (2)（本条）按凭据席位的量法已满足；上面「仍然露的」那一类，去掉存量修复以后不再有任何一步遮它，第 2 步要把它算进自己的数里。
- **回滚**（见 §5，没有迁移）：只回退代码。回滚后，这类名字后的值又会按上面的样子留在文本里。

### 3.237 键末尾 `.`、`-` 后面的大写环境变量名按它自己的词认（遗留 990 余项，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。凭据席位评审 #1650 的可选建议，在遗留 990 的定义里，v0.70.1 也有。量法和数见合入这一节的 PR 的正文。

- **以前**：`process.env.WORKER_HANDLE=ab"<密钥>\" y` 里，值规则认 `WORKER_HANDLE`（环境变量名里的 `HANDLE` 在哪儿都算），遮到引号；尾部检查 T 认的是整个键，按字段规则不是密钥名，没有接着读，于是写成存量修复读的 `=[redacted]"<密钥>\" y`。
- **现在**：后面没有收尾引号、紧挨着 `=` 的键，最后一段是 `.` 或 `-` 后面的大写环境变量名、按值规则是密钥名时，T 也认（`endsWithASecretEnvName`）。上面那行写成 `=[redacted]`。
- **核对**：`name-starts.test.ts` 加三行，每个切点整段和流都遮住。凭据席位的探针里这一类从 128 行降到 0。CI 小样本和 v0.70.1 比，由遮变露的四列都是 0；`author/starts` 加了这一类，本版写下、存量改写还会改的从 61、59 行降到 0。16 个变异补丁都让验收失败；这一处的补丁等去掉存量修复或 F1' 的门以后再加，现在的门看不出它。
- **代价**：仓库文本 882,333 行里只多遮新单测的 3 行；耗时在噪声内，仍是线性。
- **升级影响**：没有手工步骤；`tailUnproven=` 和审批时现场重算的疑似密钥会算上这类键。
- **回滚**：只回退代码。

### 3.238 外层引号收尾之后紧跟存量修复读的形状时，从值起遮到行尾（F1'，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。内核、凭据两个席位过了提案 F1'；遗留 990 之后剩下的一类，v0.70.1 也有。量法和数见合入这一节的 PR 的正文。

- **以前**：`say "token: x" <密钥>\" y` 里，值规则遮到 `x` 后面的 `"`；尾部检查 T 把这个 `"` 当外层字符串的收尾，判尾巴干净，写成 `say "token: [redacted]" <密钥>\" y`。只有存量修复在升级时读这个形状遮住它，去掉修复（遗留 919 第 2 步）就露。§3.236「仍然露的」那 1 行也是这一类。
- **现在**：外层收尾之后 256 个字符内，先遇到奇数个反斜杠加 `"`（C）、在它之前没有未转义的 `"`、界内也没有同样反斜杠数的 `"` 和它配对时，T 从值起遮到行尾（`splitShapeAfter`），整段和流一样。上面那行写成 `say "token: [redacted]`。
- **多遮**：没有配对的转义引号跟在带密钥名的外层字符串后面时，后面的普通字会丢，例如 `-e "PW_TOKEN=x" img \"x` 写成 `-e "PW_TOKEN=[redacted]`。v0.70.1 的存量修复在升级时已经丢这些字，现在挪到写入时。
- **照旧**：C 有配对（`-e "PW_TOKEN=x" img \"x\"`）、先遇到未转义的 `"`、`'` 引号。C 离外层收尾超过 256 个字符时这里不遮、存量修复遮，算进 919 第 2 步的数。
- **核对**：
  - `after-quote.test.ts` 35 条：整段、再读一遍、每个切点和逐字的流；界的两侧各一行；各部分都取最长的一行，流的扣留按各部分的上限合计 3,953 个字符（量到最多 3,952），不到上限 4,096。
  - 验收加第三道门 `rep`：本版写下的比 v0.70.1 写下再经它的存量修复多露的行，和本版写下的、存量修复还会多遮住值的行。CI 小样本上都是 0，门卡在 0；§3.236 那 1 行（`credentials/plainjson`，种子 8）现在遮住。
  - 18 个变异补丁都让验收失败，新加两个：`tail-outer-close-ignores-split-shape`（T 又不看这个形状）和 §3.237 说要等这道门的 `tail-env-name-at-end`。
- **代价**：仓库文本 882,754 行里只多遮本节自己的两个例子；耗时在噪声内，仍是线性。
- **升级影响**：没有手工步骤；`tailUnproven=` 和审批时现场重算的疑似密钥会算上这类行。
- **回滚**：只回退代码。

### 3.239 名字与值之间的分隔只写一处，`--flag` 也认 `=`、`:` 前后的空白（遗留 994，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。按提案 F1' §11（统一的分隔文法）做，一致性测试按凭据席位对 §11 的评审加了两项（起点前的一串名字字符、大写环境变量名的每个词）；v0.70.1 也有这一类。量法和数见合入这一节的 PR 的正文。

- **以前**：名字和值之间的分隔，值规则、尾部检查 T 和流的扣留各写一份。`--flag` 三处都只认 `=` 或只有空白：`--token = <密钥>`、`--token: <密钥>`、`--api-key := <密钥>` 把空白后的 `=`、`:` 当成值，后面的密钥露着；T 在有的写法上读不出值，遮到行尾。
- **现在**：分隔写在 `substrate/redaction/separators.ts` 一处：名字的是空白、`=>`、`:=`、`:` 或 `=`、空白（两边各最多 8 个）；`--flag` 的是名字的那种，或者只有空白。值规则的 `--flag`、T 的三种名字、流扣留的两条分隔都由它拼出来，一种写法三处都认或都不认。`--token: <密钥>` 写成 `--token: [redacted]`。
- **多遮**：
  - 带名字式分隔（符号前后有空白，或者是 `:`、`:=`、`=>`）的 `--flag`，裸值后面同一行还有字时，T 遮到行尾：值在哪儿结束读不出（`--password= k: <密钥>`），T 以前在这里读不出值时也遮到行尾。`run --token: <密钥> next` 写成 `run --token: [redacted]`。命令行的写法（只有 `=` 或只有空白，`--token <密钥> next`）照旧在空白处结束。
  - 符号前面有空白时，下限（v0.70.0 的规则，只会多遮）仍把空白当分隔、把符号当值，符号也遮掉：`run --token = <密钥> next` 写成 `run --token [redacted] [redacted]`。只有带密钥词的 `--flag` 才算名字。
- **照旧**：值规则里不带 `--` 的名字，分隔仍是冻结的紧跟 `[:=]`（写明的唯一例外，提案 §11 的修正）：`token := <密钥>`、`token => <密钥>` 由 T 读，遮到行尾，和以前一样。大写环境变量名只认 `=`。空白超过 8 个不算分隔。`k-v.--password = x <密钥>` 这样前面带一串名字字符的是键，裸值照旧在空白处结束（v0.70.1 也露，以前只在同一行前面有一对读不出的分隔时碰巧遮到行尾）。
- **核对**：
  - `separators.test.ts` 4 条：起点前每个可打印字符和 `a.`、`my.app.`、`cfg-` 这样的一串 × 键名、带引号的键、`--flag`、大写环境变量名（词表里每个词，含 `HANDLE`）× 四种符号 × 两边 0、1、制表符、8、9 个空白 × 四种值，共 119,560 行；其中 2,364 行在每个切点和逐字流；`--flag` 各写法的输出 14 行（钉着上面的遮到行尾）；符号落在最远处（名字起点后第 152 个字符）的一行在每个切点。
  - `NAME_SEPARATOR_REACH` 改成由 `QUOTE_MAX`、`NAME_MAX`、`BLANKS_MAX` 算出，仍是 152，上面最后一条钉着。
  - 验收加生成器 `formats/flags`（基线 0，v0.70.1 露 3,272 行）和变异 `separators-flag-narrow`（`FLAG_SEPARATOR` 改回旧写法）；19 个变异补丁都让验收失败。
- **代价**：仓库文本 883,516 行里多遮 19 行，都是写这类例子的行；多露的 4 行只是符号和值之间的空白（`--token= <密钥>` 以前从 `=` 后整段遮，现在空白算分隔）。耗时在噪声内；对抗输入 8 种满篇的写法都是线性，`--token: x` 满篇比改前慢约 3 倍（80 万字符 335 毫秒），和别的写法相当。
- **升级影响**：没有手工步骤。以前写下的这类行，存量清洗（`scrub-raw-secrets`，存量改写用同一套值规则）只遮住一部分：
  - 符号紧跟 `--flag` 的（`--token:<密钥>`、`--token: <密钥>`、`--token:=<密钥>`、`--token= <密钥>`）清洗后遮住。所以 `STEP raw-secret-scrub` 行上的 `rewritten=` 会算上这些行（CI 小样本上，v0.70.1 写下的 `formats/flags` 4,000 行里会改 1,514 行）；上一次主机报告这一项是 0，这次不是 0 不算异常。
  - 符号前有空白的（`--token = <密钥>`、`--token : <密钥>`、`--token := <密钥>`、`--token => <密钥>`），以及 `--token ="<密钥>"`、`--token=>"<密钥>"`，清洗不改，密钥仍在已存的行里（CI 小样本上改写后还有 2,273 行露值）：v0.70.1 已经把符号写成了 `[redacted]`，存下的是 `--token [redacted] <密钥>`，和「`--token <值>` 后面跟一个参数」分不出来，改写不猜。清洗报告也看不出这一类：`rewritten=` 不算；只有值带引号的（`--token [redacted]"<密钥>"`）带 T 读会遮到行尾，算进「收尾未证明」（`tailUnproven=`），只有空白的不算。
- **回滚**（见 §5，没有迁移）：只回退代码。被存量清洗改写的这类行回退代码后仍是遮住的，要找回原样只能从这次 apply 的 `BACKUP_NOW` 备份里取（§5）。

### 3.240 ssh 门的策略表按命令分隔符切段，每段都分类、取最严，放行型规则只从段首命中（遗留 148，0.70.1 之后的下一版）

> 主机步骤：窗口前；维护者本人：否；主机配置依赖：GATE_SSH_POLICY_FILE

没有迁移。按路线图 §7 的排期做；量法和数见合入这一节的 PR 的正文。

- **以前**：策略表的规则在整行里查找，第一个命中的定分类。放行型规则会把同一行里的别的命令一起放行：`uptime` 的自动批准规则把 `reboot; uptime`、`reboot #uptime` 都归为 observe，`^show\b` 把 `show x; reboot` 归为 observe。Operation 的 `command_pattern` 那一半已由遗留 195 关上，这一半在规则自己。
- **现在**：
  - **切段**：整行照旧分类一次，再按 `;`、`&`、`|`、反引号、`(`、`)`、`{`、`}`、`[`、`]`、`<`、`>` 和换行切段。换行包括 `\r`、`\n`、垂直制表、换页、U+0085、U+2028、U+2029。每段去掉首尾空白后单独分类，段里的 `^` 是段首。
  - **放行型规则只从段首命中**：observe、low、可自动批准三项里任一项比「未分类」宽的规则，在段里只有从段首命中才算，相当于前面加了 `^`。所以 `uptime` 的规则不再放行 `reboot #uptime`、`reboot uptime`、`rm -rf /srv/uptime`，这个词出现在注释、参数或路径里都不算。
  - **拒绝型规则照旧查找**：execute、medium 或 high、不可自动批准的规则，在段里任何位置命中都算。
  - **取最严**：每段另按旧办法（所有规则都查找）再分一次，结果每一项取最严。有一段是 execute 就是 execute，影响半径取最大，每段都可自动批准才可自动批准，有一段未分类就是未分类。上面几行现在都是未分类（execute、medium、要审批），observe 的 Operation 拒绝执行。
- **多拦**：
  - 拒绝型规则以前拦下的行照旧拦下，因为整行的分类也在取最严的范围里。现在它还能在分隔符后面找到自己的命令：`^rm -rf\b` 把 `cd /; rm -rf x` 归为 high，声明 medium 的 Operation 拒绝执行。
  - 分隔符在引号里、反斜杠后面也切，模板渲染进去的参数值也切。门不知道远端怎么读引号：单引号对 POSIX shell 是一个词，对 RouterOS 这类设备 CLI 不是。
  - 代价是无害的值也会被切：`show interface {name}` 收到 `uplink (wan)` 时，observe 的 Operation 要策略表放行每一段才跑。要挡这种值，在 `params_schema` 里收窄参数，不要往表里加 `.*` 这类放行规则。§3.262 起，模板参数值里带分隔符的在门上直接拒绝，不再走到切段。
- **照旧**：没有分隔符、规则又从命令第一个词起写的，分类和以前一样。accept-s2 的 ssh 门策略表是空的（每条命令都未分类），它的 Operation 声明 execute、high，行为不变。
- **核对**：
  - `ssh.test.ts` 新增 9 条。
  - 和两个旧分类器对照：5,000 行随机命令 × 6 张表，共 3 万组。没有一组在任何一项上比只看整行的旧分类器松，4,040 组更严；也没有一组比本 PR 初版（每段所有规则都查找）松，1,240 组更严。
  - 22 个变异都让测试失败：只分类整行、不分类整行、各项取松、分隔符各少一类、段不去空白、段里放行型规则也查找、拒绝型规则也只从段首、去掉每段查找的那一遍、「放行型」的判断各少一项。
  - 一行 30 万段（240 万字符）分类用 199 毫秒，线性。
- **窗口前只读核对**：看主机上每个 ssh 门的 `GATE_SSH_POLICY_FILE`。没设或是 `[]` 的跳过。非空的，列出其中的放行型规则（`mode` 是 observe、`blastRadius` 是 low，或 `autoApprovable` 是 true），对每个门看两件事：
  1. 模式不以 `^` 开头的放行规则，升级后只从段首命中。靠它在命令中间命中才放行的命令会变成未分类，例如 `status` 不再放行 `systemctl status nginx`，要改写成从命令第一个词起的 `^systemctl status\b`。
  2. 这个门上 observe 的 Operation 会发出带分隔符的命令（管道、`;`、`&&`，例如 `show log | include error`）时，每一段都要有一条从段首命中的放行规则。
  有要补的，把门、规则和例子报给维护者决定，补好再升级。
- **升级影响**：平台自带的门没有非空的策略表，没有手工步骤。自己写了策略表的门见上一条，没补的规则会让 observe 的 Operation 拒绝执行，往严的一侧失败。
- **回滚**：只回退代码。

### 3.241 Handle 带上工作区允许的模型，llm-proxy 只放行这些模型（M1，llm-usage 0004，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

**迁移 llm-usage 0004**：约束 `llm_usage_refusal` 允许的 `refusal_scope` 多一个取值 `workspace_allowed_models`，其余条件与 0003 相同。迁移随正常升级自动执行，在同一个事务里重建约束并校验：整个事务持 `llm_usage` 的 ACCESS EXCLUSIVE 锁，校验扫一遍表。迁移在 `up` 之前跑，旧栈对 `llm_usage` 的写入和预算查询在这次扫表期间等待，表不大时是毫秒到秒级。

- **以前**：工作区「模型与配额」里的允许模型（AgentPolicy `allowedModels`）只在内核替运行选模型的地方生效，也就是入口智能体的模型和 WorkerSpec 的模型。llm-proxy 只查供应商白名单，所以拿着 Handle 的进程可以请求白名单里有、本工作区却不允许的模型（`docs/ai-native-architecture-review-2026-12-03.md` §5.2）。
- **现在**：
  - **Handle 上带列表**：内核铸每个 Handle 时都读一次工作区当前的允许列表，覆盖入口、Worker、管理智能体、MCP 会话、service，衰减出来的子 Handle 也一样。列表非空时写进 Handle 的 `mdl`，每项是 `<provider>/<模型 id>`。列表为空表示不限，这时 Handle 不带 `mdl`，行为与以前相同。
  - **子 Handle 不继承父 Handle 的列表**：子 Handle 带的是它被铸那一刻工作区的列表，不与父 Handle 的列表取交集。列表是工作区的设置，不是父 Handle 往下传的授权。
  - **llm-proxy 的拒绝**：查完供应商白名单之后、查预算之前，llm-proxy 检查 `mdl`。列表外的模型回 **403 `model_not_allowed`**（`scope: workspace_allowed_models`），请求不转发上游。`GET /v1/models` 也只列出允许的模型。错误消息里不写模型名，也不含数字，pi 不会把它当成临时错误自动重试。
  - **拒绝的记录**：每次拒绝都先记一条 `refused` 用量，0 token、0 费用，scope 为 `workspace_allowed_models`。内核收下这条记录（最多等 5 s）之后，llm-proxy 才回 403，送达超时的处理与预算拒绝相同。
  - **对运行的影响**：Worker 的调用全部这样被拒时，Task 失败 `model_refused`，它所在的 GoalRun 暂停 `model_refused`。入口 Turn 只看预算拒绝，「预算用完」的系统消息不会因为模型被拒而出现。
  - **Handle 重铸**：工作区策略改动后，入口 Handle 在下一轮重铸，这一点原来就按策略的 `updated_at` 比较。管理智能体缓存的 Handle 在允许列表变了之后重铸。
  - **不换模型**：请求体里让供应商换模型的字段一律剥掉并记 warn：Anthropic 的 `fallbacks`（连同它的 beta）、OpenAI 兼容路由的 `models`，pi 都不发。转发上游的是检查过的对象重新序列化，不再是原字节。
- **生效时机**：收紧允许列表只对之后铸的 Handle 生效。
  - 已经在跑的 Worker 和入口容器用的是铸 Handle 时的列表。MCP 会话与 service 的 bearer Handle 也一样，它们最长分别有效 30 天和 365 天。
  - **升级前签的 Handle 没有 `mdl`，在撤销或过期之前不受限。** 限制了模型的工作区，升级后在 `list_handles` 里撤销长期的 service / MCP Handle 并重签。
- **升级影响**：没有手工步骤。
  - 没设允许列表（列表为空）的工作区，行为不变。
  - 设了列表的工作区，请求列表外模型的调用以前会放行，升级后回 403。
- **回滚**（见 §6 一行）：llm-proxy 与内核一起回退，不能只回退内核。上一版内核不认这个 scope，会让这条记录重试最多一天后丢弃。
  - 默认保留 schema 与 `refused` 行。上一版的 `sessionRefusedOnly` 把这些行也算进「只被拒」，所以回滚前这样失败的会话照旧判 `model_refused`。
  - 要连 schema 一起撤，按 0004 文件头的步骤做：先删 `refusal_scope = 'workspace_allowed_models'` 的行，再加回 0003 的约束。
  - 升级期间在限制了模型的工作区签的 service / MCP Handle 带 `mdl`，上一版不认，回滚后回 401，要重签。
- 下一次主机升级的提示要带上本节。

### 3.242 新工作区的日成本上限默认 $10，到 80% 提醒（M2，task 0017，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

**迁移 task 0017**：给每个还没有 `task.daily_cost_budget_usd` 行的工作区写一行 JSON `null`（不限），`updated_by` 为空。已有这一行的工作区（所有者设过数字或不限）不动。迁移随正常升级自动执行。

- **以前**：`task.daily_cost_budget_usd` 的出厂值是不限，所有者不设，工作区一天花多少都没有上限。
- **现在**：
  - **出厂值 $10/天（UTC）**：升级后新建的工作区没有这一行，读出厂值：花到 $10 时新的委派被拒，llm-proxy 对它的模型调用回 402 `budget_exhausted`（`scope: workspace_daily_cost`），这两处原来就有，只是出厂值从不限变成 $10。`/internal/llm-budget-exhausted` 对没有这一行的工作区也按出厂值算。
  - **升级前就有的工作区不变**：迁移写的不限行让它们照旧不限。`list_quotas` 里这一行 `isDefault: false`、`updatedBy: null`，所有者用 `set_quota` 改。
  - **80% 提醒**：一批用量让工作区当天花费从 80% 以下跨到 80% 以上时，内核写一条 `BudgetWarning`（`scope: workspace_daily`，新字段 `budget: workspace_daily_cost`），每天每工作区一次。原来的 token 日预算提醒带 `budget: workspace_daily_tokens`。这个事件由站内通知推给所有者（§3.245）。
  - **`list_quotas`**：日成本那一行多带 `used`（UTC 今天的花费，美元）和 `resetsAt`（下一个 UTC 零点，花费从这时重新算），不限时也带；其他行不带。这是控制台后端跟进的 CB2（控制台需求 C-032），显示由控制台车道适配（`docs/console/backlog.md` C-032）。
- **升级影响**：没有手工步骤，已有工作区行为不变。之后新建的工作区（包括试用工作区）一天花到 $10 就停，要更高由所有者设。
- **回滚**（见 §6 一行）：只需回退代码，迁移写的行在上一版读作不限，与没有这一行相同。升级后新建、没有这一行的工作区在上一版里不限。
- 下一次主机升级的提示要带上本节。

### 3.243 工具结果字符串里的 JSON 文本也按 JSON 读（遗留 917，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。量法和数见合入这一节的 PR 的正文。

- **以前**：字符串解码后本身又是 JSON 文本（工具把另一个工具的 JSON 输出放进字段返回）时只解码一层：输出里 `\n` 后的 `Bearer`、`Basic` 值露着，env 行、`--password` 等从值遮到这个字符串的末尾。
- **现在**：这样的字符串按 JSON 文本再读，最多往里 6 层，读法和它单独给出时相同。
- **升级影响**：没有手工步骤。存量清洗会改写以前写下的这类工具调用记录，`rewritten=` 算上它们；门调用 Observation 的截断副本（`gateCallObservations`）也按新读法数。以前遮到字符串末尾的几行在存量里已经遮掉，找不回来。
- **回滚**（见 §5，没有迁移）：只回退代码；改写过的行仍是遮住的。
- 下一次主机升级的提示要带上本节。

### 3.244 工具参数、审计副本、门调用 Observation、图属性里的 JSON 文本也按 JSON 读（遗留 1011，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

没有迁移。量法和数见合入这一节的 PR 的正文。

- **以前**：结构化的值里，字段的字符串本身是 JSON 文本（另一个程序或工具的 JSON 输出）时，只当一段文本读：里面 `\n` 后的 `Bearer` 值露着，env 行、`password:`、`--password` 等从值遮到这个字符串的末尾，后面的行和字段一起没了。§3.243 只改了工具结果这一侧。
- **现在**：工具调用参数（直播的工具增量和记录里的参数）、`redactSuspectedSecrets` 这条规则下的副本与计数（调用参数和审计载荷的副本、门调用 Observation、审批与验收的原因、凭据审查与拒收检查的计数）、图里 Fact 与 Object 的属性，遇到这样的字符串都按工具结果的读法读：转义的字符串解码后读，最多往里 6 层，里面的键按字段名规则读（不带字段名规则的副本也是，只用在 JSON 文本里的键上）。
- **升级影响**：没有手工步骤，不改写存量。存量清洗只计数的几类（`taskInputs`、`auditPayloads`、没带标记的 `gateCallObservations`、`factProperties`、`objectProperties`）按新读法数，和上一次可能不同。拒收检查在这类字符串里多认出的值也算，以前收下的少数内容可能被拒。
- **回滚**（见 §5，没有迁移）：只回退代码；之后写下的副本保持写下时的样子。
- 下一次主机升级的提示要带上本节。

### 3.245 站内通知：与本人有关的七种事件写成通知，`list_notifications` / `mark_notifications_read`（CB7，linkage 0004，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

**迁移 linkage 0004**：新表 `notifications`，每人每个事件一行；强制 RLS 只让本人读和标已读，触发器只允许把未读标成已读、一次。纯新增，迁移随正常升级自动执行。

- **以前**：审批等人决定、自己的请求有了结论、任务失败、目标完成 / 失败 / 暂停，只在相关对话里写一条消息，人不在那个对话里就看不到。工作区日预算到 80% 的 `BudgetWarning`（§3.242）没有推给人。
- **现在**：
  - 内核在写那条对话消息的同一个事务里给相关的人各写一条通知，提交后向这个人在线的会话推 `notification.created`：
    - `action_request_pending`：给每个能决定这条审批的人；
    - `action_request_decided`：批准、拒绝、过期时给发起人；本人自己做的决定不发，目标步骤的审批不发；
    - `task_failed`：发起人的任务失败时，带失败类别；目标步骤和带用途的任务（评估等）不发；
    - `goal_completed` / `goal_failed` / `goal_paused`：给目标的发起人；本人暂停的不发，按本人的话确认完成的不发；所有者挂起时带 `held: true`；
    - `budget_warning`：工作区日预算（token 或成本）跨过 80% 时，给每个在用的人类所有者。
  - 通知只带种类、对象（类型和 id）和几个封闭取值（枚举、数字、布尔），不抄任何自由文本；打开对象时由对象自己的读权限决定看到什么。只发给在用的人类 Principal；同一事件重投只写一条、只推一次。
  - 新能力（人类通道，成员及以上）：`list_notifications` 列本人的通知，新的在前，可按未读、种类过滤，按游标翻页，答复带未读数；`mark_notifications_read` 按 id（最多 200 个）或「到某一条为止」标已读，重复调用不再改变什么，别人的 id 忽略、不报 404。每次调用照常写审计。
  - 控制台还没有入口：控制台改版的铃铛合入后再接上（`docs/console/backlog.md` C-007）。在那之前通知照常写下和推送，控制台不显示。
- **升级影响**：没有手工步骤。升级前已经处理过的事件不补发通知。删工作区（`purge_workspace`）一并删掉它的通知。
- **回滚**（见 §6 一行）：只需回退代码，上一版不读不写这张表，表和已写的行留着无害。
- 下一次主机升级的提示要带上本节。

### 3.246 定时任务：建、改、暂停、恢复、删除与查询（C-006 TR2，goal 0021、worker 0015，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

**迁移 goal 0021、worker 0015**：新表 `triggers`（定时任务）、`trigger_revisions`（每一版做什么、何时、预算）、`trigger_runs`（每次到点，TR3 起写），各带按工作区隔离的 RLS（与 goal 模块的其他表一样只启用、不 force：请求在 `nexttime_app` 角色下跑，它不是表的属主，RLS 对它照样生效）和守卫：状态只走设计 5.6 / 5.13 的边，修订写下后不改，生效中的修订只前进，同一计划时刻至多一条运行。worker 0015 给修订加到它钉住的 Procedure 或 WorkerDefinition 版本的外键。纯新增，迁移随正常升级自动执行。

- **以前**：定时任务只有契约（TR1），14 个能力调用都答 501。
- **现在**：
  - 平台设置多三项，平台管理员用 `update_platform_settings` 改：`triggersEnabled`（总开关，默认关）、`triggerMinIntervalMinutes`（两次时刻的最短间隔，默认 15 分钟）、`triggerActiveLimitPerPerson`（每人同时生效的上限，默认 5）。控制台的设置页还没有这三项，等定时任务页面一起做（`docs/console/backlog.md` C-006）。
  - 接上 10 个能力：`list_triggers`、`get_trigger`、`list_trigger_runs`、`preview_trigger_schedule`、`create_trigger`、`update_trigger`、`pause_trigger`、`resume_trigger`、`release_trigger_hold`、`delete_trigger`。建和恢复按固定顺序核对，开关关着回 409 `triggers_disabled`，工作区每日成本上限为空回 409 `daily_cost_cap_unset`，超过每人上限回 409 `active_trigger_limit`。所有者暂停别人的定时任务就是锁定，只有所有者能解除。
  - 每次变化写一条审计 `trigger.<变化>`，提交后给创建人推 `trigger.updated`。
  - 还不会到点运行：开关打开后建出的定时任务只记下一次时刻，定时器在 TR3。`run_trigger_now` 与提议三件仍答 501，`prompt` 这一种在 TR3b 之前答 501。
- **升级影响**：没有手工步骤。开关默认关，升级后行为不变，直到平台管理员打开它。删工作区（`purge_workspace`）一并删掉它的定时任务、修订和运行记录。
- **回滚**（见 §6 两行）：只需回退代码，上一版不读不写这三张表，表和已写的行留着无害；平台设置里多出的三项上一版不读，值留在设置里，再升级时照旧。
- 下一次主机升级的提示要带上本节。

### 3.247 定时任务到点运行：定时器、错过与补跑、发起前核对、平台暂停、三种通知、`run_trigger_now`（C-006 TR3，core 0066、goal 0022、linkage 0005，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

**迁移 core 0066、goal 0022、linkage 0005**：core 0066 让审计的「经由」（`acting_through`）多一个取值 `trigger`；goal 0022 给 `goal_runs` 加三列 `trigger_id`、`trigger_run_id`、`read_only`（写下后不改），加两条提交时互相核对的约束触发器（目标说是哪次运行建的，那次运行也得说建的是它）和两个索引；linkage 0005 让通知多三种，对象都是定时任务。都是新增或放宽，迁移随正常升级自动执行。

- **以前**：定时任务能建、能改，到点不运行；`run_trigger_now` 答 501。
- **现在**：
  - 内核每 15 秒取一次到点的定时任务（每次最多 20 个，按数据库时间），每个在自己的事务里跑：锁住它（别的内核或别的一次已锁住就跳过），确认仍生效、确实到点、总开关开着，再建目标、记运行、算下一次。状态全在数据库里，重启或多开内核既不丢也不重跑同一时刻。
  - 错过的时刻（内核停过、开关关过）逐个记成跳过（`missed`，每次最多 100 条，审计 `trigger.missed` 记总数），只跑最近的一个；前面有错过的、或比计划晚超过 5 分钟的那次记为补跑（`catch_up`）。已经跑过的时刻不再跑（比如数据库时钟回拨），直接排到它之后的下一个时刻，没有下一个就结束。
  - 发起前按顺序核对，不过就记一条跳过、不建目标：创建人不再有发起权（`owner_ineligible`）、钉住的版本不再发布（`target_unpublished`）、上一次的目标还没结束（`overlap`）、工作区没有日成本上限（`daily_cap_unset`）、当天花费已到日成本上限（`budget`）、创建人的智能体被评测封存暂停（`agents_paused`）。都过了就以创建人的名义建目标，按建定时任务时给的长期确认直接确认；规划被拒记 `plan_refused`，其他错误记 `internal_error`，都算发起失败。
  - 只读的定时任务建出的目标是只读的：步骤拿到的 Handle 不带执行类能力和门，动作直接被拒，不进审批。
  - 平台暂停：创建人失去发起权（`owner_authority_lost`）或版本下架（`procedure_unpublished`）跳过一次就暂停；连续失败（发起失败、目标以失败结束）到定时任务设的次数就暂停（`consecutive_failures`）。审计 `trigger.auto_pause`，由创建人恢复，恢复不清零连续失败数。一次性的、或没有下一个时刻的，跑完就结束（`trigger.end`）。
  - 通知（站内，给创建人）：`trigger_auto_paused`（平台暂停，带原因）、`trigger_run_skipped`（同一原因连着跳过只发第一次，错过的时刻不发）、`trigger_run_failed`（发起失败；引起暂停的那次只发暂停）。目标本身的完成、失败仍是 §3.245 的 `goal_*` 通知。
  - 审计：定时任务建的目标、它的确认、平台的暂停 / 结束 / 错过记录写 `acting_through = trigger`，行为人是创建人，payload 带 `fromTrigger`（定时任务与那次运行）；读的时候 `actingName` 是那次运行所用版本的名字。
  - `run_trigger_now` 接上：创建人让生效中或暂停中的定时任务立即跑一次（`cause: manual`），核对同上，不改状态、下一次时刻和连续失败数，不发通知；所有者锁定中 409 `illegal_transition`，开关关着 409 `triggers_disabled`。
  - 每次运行给创建人推 `trigger.run`，状态变了推 `trigger.updated`。提议三件（TR3c）仍答 501，`prompt` 这一种在 TR3b 之前答 501。控制台还没有定时任务页、立即运行按钮和这三种通知的显示（`docs/console/backlog.md` C-006、C-007）。
- **升级影响**：没有手工步骤。总开关默认关，关着时定时器什么都不取。开关打开时已经过了时刻的定时任务，第一次取到时把过去的时刻记成错过、只补跑最近的一次。
- **回滚**（见 §6 三行）：回滚前先由平台管理员关掉总开关（`update_platform_settings` 设 `triggersEnabled: false`），再取消还没结束的只读定时任务目标（`cancel_goal`；查哪些：`select workspace_id, id from goal_runs where read_only and status not in ('completed', 'cancelled', 'failed')`）。上一版不读 `read_only`，没结束的只读目标回滚后不再只读，有低影响自动批准规则时它的写操作可能被自动执行。然后只需回退代码。上一版不写这些列、这个取值和这三种通知，定时任务写下的审计行、目标和通知留着；回滚期间定时任务不再到点运行，再升级时按错过处理。
- 下一次主机升级的提示要带上本节。

### 3.248 定时任务的只读运行以「已汇报」结束（C-006 TR3b，goal 0023，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

**迁移 goal 0023**：检查约束 `goal_runs_outcome` 放宽成「已完成的目标可以没有结果」（结果仍只在已完成的目标上，仍与依据同空同不空）；新加检查约束 `goal_runs_reported`（已完成而没有结果的，只能是定时任务建的只读目标）；状态转换函数多一条 `running → completed`；状态守卫加两条核对：这条边不带结果，没有结果的结束只能从 `running` 来、只读、由定时任务建、没有任何验收检查、生效计划没声明验收、每一步都已做完；引用先例的守卫只认有结果的目标。都是放宽或只在新边上生效，迁移随正常升级自动执行。

- **以前**：定时任务的只读运行步骤做完就进入验收。计划里没有验收检查时，平台补一条请求人确认，目标停在「验收中」等人点。下一次时刻因为上一次没结束被跳过（`overlap`）。
- **现在**：
  - 定时任务建的只读目标，计划没声明验收检查的，步骤做完就以「已汇报」结束：库里是 `status = completed`，`outcome` 与 `outcome_basis` 都为空；线上 `GoalRun.outcome` 与对话里 `system.goal_update.outcome` 是 `reported`，变化（`change`）是 `report`，审计 `goal_run.report`。不判达成与否，不补请求人确认。
  - 已汇报的目标不当先例（`find_goal_precedents` 和入口上下文都不列，`propose_goal` 引用它答 400，库也拒），不进 Worker、Procedure、技能的达成率统计，不发 `goal_completed` 通知（结果在定时任务的对话里）。`propose_goal` 引用不合格先例的提示改成「不是请求人判过达成与否的已完成目标」。
  - 会动手的定时任务（非只读）、或计划声明了验收检查的（包括 Procedure 里没写检查的「验证」步骤，它变成请求人确认），照旧进入验收。
  - 控制台：目标页、列表、对话进度行与目标卡片显示灰色「已汇报」；审计页认得 `goal_run.report`。
  - 内核审计核对（I-G5）多一项 `reported`：已完成而没有结果的目标，若不是定时任务的只读运行、有验收检查、生效计划声明了验收或者有步骤没做完，就报出来。
  - 契约：shared 新增 `GoalOutcome`（多一个 `reported`），`GoalRun.outcome` 与 `system.goal_update.outcome` 改用它；Task 与 Turn 不变。入口提示词的变化列表加上 `report`。
- **升级影响**：没有手工步骤。升级前已在「验收中」等确认的只读定时任务目标照旧等确认，由请求人确认或取消。
- **回滚**（见 §6 一行）：先照 §3.247 关总开关、取消没结束的只读定时任务目标，再回退代码。上一版把已汇报的行读成一个没有结果的已完成目标（不计数、不当先例、不发通知），它自己不写这种行；回滚后新的只读运行重新进入验收、等请求人确认；引用已汇报的目标当先例，上一版应用层不拦，由库守卫拒成内部错误而不是 400。
- 下一次主机升级的提示要带上本节。

### 3.249 定时任务的「一段话」（C-006 TR3b，无迁移，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

- **现在**：`create_trigger` / `update_trigger` 接受 `action: { kind: 'prompt', text }`（以前答 501），成员即可建，一律只读。写修订时钉住工作区的只读 Worker（规则见设计 5.15），没有答 409 `no_read_only_worker`；到点编成一步计划交给它，以「已汇报」结束（§3.248）。预算取平台设置新字段 `triggerPromptBudget`，也是逐项上限。只读运行的步骤不再拿到 `propose_*`。一次到点抛错先在同一次 tick 里重跑一次。
- **升级影响**：总开关默认关，没有存量；平台设置读不到新字段时取默认值。
- **回滚**：先关总开关、暂停或删掉 `prompt` 定时任务，再回退代码；回滚后定时任务整体不运行（§3.247）。

### 3.250 入口智能体替人提议定时任务（C-006 TR3c，goal 0024，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

- **现在**：入口智能体可用 `propose_trigger` 提议一个定时任务或改一个已有的，在本人对话里留卡；本人 `confirm_trigger` 才生效，`reject_trigger` 或 7 天不定就作废。goal 0024 让一个任务只有一份提议在等，等待时不写本人修订。
- **升级影响**：已有工作区采用新入口模板才有这四个能力。
- **回滚**（§6 一行）：先决定或让等待中的提议过期，再回退代码。

### 3.251 对话附件：文本文件与图片（C-005 AT0–AT3，core 0067，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

- **现在**：对话里可以带文本文件和图片给入口智能体（上传、下载、「读取了」、「附件」面板与移除）。平台设置有附件开关与图片开关，默认都关，由平台管理员在「平台设置 › 对话附件」打开；附件有配额与保留期，到期由内核收割。图片只交给标了「能看图」的模型，给不能看图的模型发带图的消息会被拒（`model_no_vision`）；交给模型的图必须画得出，否则列为没有给出。
- **升级影响**：core 0067 纯新增三张表（§6 一行）。内核与 agent-host 同一次升级（启动帧有新字段）。可选环境变量 `ATTACHMENT_EXPIRY_INTERVAL_MS`（保留期收割的间隔），不设用默认值。能看图的模型要由平台管理员在「模型与供应商」里勾上「能看图」（或在 yaml 的模型下写 `vision: true`），平台不会自己探测。开了附件之后备份体积会随附件增长，预留余量。
- **回滚**（§6 一行）：先关附件开关，再回退代码；表留着无害。

### 3.252 Outbox 投递失败后等一会再试；崩溃重试不重复请求动作（遗留 1064、1068、1078，core 0068，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

- **以前**：Worker 崩溃后 Task 自动重排，哪怕失败的运行已经请求过动作，同一个写动作可能被请求两次、同一张审批卡再找人一次；Outbox 投递失败后立刻重试，约 2 秒就进死信。
- **现在**：Worker 崩溃时，若它或它拉起的子 Worker 已请求过动作（已执行、执行中、待批、被人拒绝或结果未知），Task 直接记失败（`worker_failed`）、不自动重来，由入口智能体或人决定；判断本身失败时也停下不重排。Worker 被吊销的同时发起的动作请求会被拒（401），不会在判断之后落到被吊销的运行名下（#1747）。Outbox 投递失败后 2 秒起翻倍等待、上限 10 分钟，第 10 次约在 17 分钟后才进死信；`ops.outbox_stuck` 的样本把死信行单列。
- **升级影响**：core 0068 纯新增一列（§6 一行），没有手工步骤。
- **回滚**（§6 一行）：只需回退代码；派发器回到按轮询间隔重试。

### 3.253 入口智能体的模型调用出错时，对话里说明是哪一种（遗留 1066，无迁移，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

- **以前**：入口 Turn 的最后一次模型调用被拒、被限流或失败时，这一轮无声地记成成功，看起来结束了但没有回答。
- **现在**：这一轮记为失败，对话里写一行 `system.model_call_failed`，按未绑定 / 被拒 / 限流 / 上游出错说明原因和该做什么，控制台按种类提示。agent-host 日志里对应的 warn 文字改了。
- **升级影响**：没有手工步骤。
- **回滚**：只需回退代码。

### 3.254 只等你确认的目标进「等你决定」；决定之后通知自动已读（遗留 1065、1036，linkage 0006，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

- **现在**：目标的验收只差请求人确认时，请求人收到一条 `goal_awaiting_confirmation` 通知，目标进「等你决定」，对话里一行写明去哪确认，页头写「等请求人确认」。升级时已经停在这一步的目标要等下一次推进（继续、重新验收）才发通知，但「等你决定」读时就算，升级后马上能看到。动作请求被批准、驳回或过期后，审批人那条「有一个动作请求等你审批」自动变成已读；目标不再等时它的通知同样标已读。
- **升级影响**：linkage 0006 只改通知种类的 CHECK（§6 一行），没有手工步骤。升级前已经决定的请求，旧通知不补标，仍要手点或「全部标为已读」。
- **回滚**（§6 一行）：只需回退代码。

### 3.255 备份带上门宿主数据；在线恢复先停运行时容器；容器日志有上限（遗留 1070、1071，无迁移，0.70.1 之后的下一版）

> 主机步骤：窗口前、应用后；维护者本人：否；主机配置依赖：LOG_MAX_SIZE、LOG_MAX_FILE

- **现在**：每日备份包含门宿主（`gate-host/`）的数据，它的密钥仍只在 `secrets/`，要另存；在线恢复先停掉 worker-supervisor 拉起的运行时容器；恢复演练抽样比对文件包，解包失败或被中断时删掉暂存的密钥材料；新增只读的 `restore-gate-check.sh` 与运维手册「恢复后核对」一节。compose 给所有服务定 json-file 日志、50 MB × 3 份轮转，worker-supervisor 建的容器同样带上，可用可选的 `LOG_MAX_SIZE` / `LOG_MAX_FILE` 调整。
- **升级影响**：
  - 每个服务的 `logging` 都变了，`docker compose up -d` 会重建全部服务；已经在跑的常驻入口与管理容器要等它们下次被重建才带上上限。
  - 日志 driver 显式写成 json-file：主机默认 driver 若不是它，项目容器的日志去向会变（例如 `journalctl` 里看不到了）。
  - 从这一版起的备份才有 `gate-host/`；`secrets/` 仍要另存。
- **窗口前**：`docker info --format '{{.LoggingDriver}}'` 记下主机默认的日志 driver，报告里写明默认是什么、项目容器的日志现在在哪。
- **应用后**（报告进 `docs/host-upgrades/`）：
  1. `docker inspect --format '{{json .HostConfig.LogConfig}}'` 看一个 compose 服务和一个 worker-supervisor 拉起的容器，都应是 json-file 50m / 3；
  2. `docker compose run --rm -e BACKUP_NOW=1 backup`，`tar -tzf` 新的 `files-<ts>.tgz` 应有 `gate-host/`；
  3. `sh scripts/drill-restore.sh`，期望多出 `PASS resolve-files`、`files-staged`、`files-dirs`、`files-sample`、`files-cleanup`，跑完数据目录下的 `restore/` 不留东西；
  4. 先跑 `sh scripts/drill-restore.sh --keep --no-files`（只留临时库、不暂存文件，主机上不多出未加密的密钥副本），再跑 `sudo sh scripts/restore-gate-check.sh --db <临时库>`，应能跑出 `SUMMARY`（在临时库上它反映的是 dump 之后门做过的事），最后按演练打印的那条命令 drop 掉临时库。
- 在线恢复（停运行时容器那一步）只在真正故障恢复时走，主机上不演练。
- **回滚**：只需回退代码；回退后日志选项随下一次重建恢复成主机默认。

### 3.256 内核连接池：取连接与事务空闲有上限（遗留 1069，无迁移，0.70.1 之后的下一版）

> 主机步骤：窗口前；维护者本人：否

- **现在**：内核主池取连接最多等 30 秒，事务中闲置超过 5 分钟的会话由 Postgres 结束；借出的连接出错（如 Postgres 重启时）不再让内核崩。CLI 的池不受影响。
- **升级影响**：无需操作。升级后日志可能出现 `adapters/db/pool: checked-out client error`（25P03，闲置事务被结束）或 `timeout exceeded when trying to connect`（等满 30 秒），平时不应出现，出现时按 `operations.md` §11 查。
- **窗口前**（只读基线，不阻断升级）：`docker compose exec -T postgres psql -U nexttime -d nexttime -c "select count(*), max(now() - state_change) from pg_stat_activity where datname = 'nexttime' and state = 'idle in transaction';"`。现在就有闲置超过 5 分钟的事务时，升级后它们会开始被结束，先查清是哪一类再升。
- **回滚**：只需回退代码。

### 3.257 对话附件第二期：文档、表格与 PDF 经解析服务读（C-005 AT4，core 0069，0.70.1 之后的下一版）

> 主机步骤：应用后；维护者本人：否

- **现在**：多一个服务 `attachment-parser`（第 12 个镜像，无网络、无凭据、只读文件系统，一文件一子进程）。平台设置的「允许对话里的文档、表格和 PDF 文件」**默认关**，打开且解析服务在跑时，对话里才能上传这三类，内容按页、按行给到智能体。core 0069 纯新增（§6 一行）。日常怎么看、够不着时、解析库出安全公告时怎么办见 `operations.md` §17。
- **升级影响**：`pull-images.sh --prefetch` 多拉、多验签一个镜像；多一个常驻容器；内核多一个只读挂载和两个变量，都在 compose 里写好，不需要改 `.env`。升级后内核还不会把任何文件交给它，直到平台管理员打开文档开关。
- **应用后**（只读）：`docker compose ps attachment-parser` 为 running；`docker inspect -f '{{.HostConfig.NetworkMode}} {{.HostConfig.Runtime}}' <解析服务容器>` 为 `none` 与守护进程的默认运行时；`docker inspect -f '{{.RestartCount}}' <解析服务容器>` 隔几分钟读两次不变；控制台「运行状态」的服务健康里有解析服务一行。`accept_s2` 的文档场景默认只跑只读的 `doc-parser`；写入那半段要设 `ACCEPT_ATTACHMENTS=1`，会临时打开两个平台开关、跑完设回，主机上要维护者当场同意（`host-accept-s2.md` §2）。
- **回滚**：回退前先 `docker compose rm -sf attachment-parser`（旧版本的 compose 没有这个服务；不删的话，它作为孤儿容器留着，compose 每条命令都会在 stderr 打一行警告，v0.70.1 的 S2 有一步把 stderr 并进输出读，会因此失败）。卷可留可删。之后**只需回退代码**：core 0069 对上一版是纯新增，0067、0068 也是（§6）。AT4e 的 staging 演练（从 v0.70.1 升）里，`rollback-code` 的迁移、`up` 和验收只有一处失败，原因就是没删这个孤儿容器（`ops-runner-yaml` 读到了警告行），与 schema 无关。

### 3.258 预算按计入量判、子 Task 向调用方借预算、目标步骤与顶层委派的续作（遗留 967 阶段 2、5 与阶段 3 的 W3-0–W3-3b，遗留 971、365；llm-usage 0005，task 0018–0021，goal 0025，0.70.1 之后的下一版）

> 主机步骤：窗口前；维护者本人：否

- **现在**：
  - 用量与计入预算的量分开：缓存重读按十分之一计入，Task、目标与工作区每日 token 预算都按计入量判；用量、按天用量与评测照旧全额，两数不同时控制台并列显示（#1785、#1786）。
  - 模型目录标出没有价格的模型，控制台写明日成本上限管不到它们；模型价格仍由平台管理员在供应商配置里设，控制台还没有价格输入（遗留 1104）（#1787）。
  - Worker 起的子 Task 一律向调用方借预算，最多借调用方没用完部分的一半，结束时没用完的还给调用方（#1788）。
  - 结果契约多了可选的 `unfinished`；顶层 Task 带它上报时，内核按自己记的用量判一次是否停在预算线附近（#1789）。目标步骤的尝试判为到线、还有事没做完时，推进器起下一次尝试接着做，默认最多续 3 次，续作占用步骤的尝试次数；配额 `task.max_continuations`（默认 3，0 关闭，上限 10）（#1790）。
  - 目标之外的顶层委派也一样：判为到线时平台以同一个人的身份起下一段，同一个定义与输入、新的预算，权限不超过上一段；和目标步骤共用 `task.max_continuations`，交回的未完成清单和上一段相同、这个人已不能起这个 Worker、链头的会话已撤销或配额已满时不续。审计 `task.continue`、`task.not_continued`（带原因）（#1793）。
  - 续作链从第二段起，和此前各段比没有新的门调用、也没有新观察到的事实，就不再续（`task.not_continued` 的 `no_progress`）；只算内核自己记的。目标里的步骤遇到这种情况（或交回的清单和上一次相同）不再续，这次尝试的结果就是这一步的结果，目标暂停等人看（#1796）。
- **升级影响**：
  - 已确认、还在跑的目标，预算是按旧计法确认的，升级后同样的数大约能花到原来的三倍；墙钟与日成本上限照旧管着。工作区每日 token 预算同样按计入量判，同样的配额能跑的调用更多。
  - 目标外 Worker 起的子 Task 不再各拿一份默认预算：调用方没用完的不到 2 个 token 时，`invoke_worker` 返回 429 `task_budget_exhausted`。依赖「每个子 Task 都有满额默认预算」的 Worker 定义，升级后子 Task 会更早停下。
  - 内核与运行时镜像同版本升级（结果契约的 `unfinished`、`get_task` 的 `continuationOf`）。不想要续作的工作区把 `task.max_continuations` 设为 0；已经开始的段照常跑完。链结束的说明与通知、执行类请求去重（W3-3c、W3-3d）和修遗留 1118（被收回的授权不再被续作与崩溃重试带下去）都和这一版一起发（`loop.json` 的 `release.freeze`，§3.259）。只在容器的 shell 里干活、不经过门的 Worker 永远看不出进展：它的链第一次续作照常，第二次就停（偏严，设计 §4.6）。
  - 应用 llm-usage 0005 期间 `llm_usage` 表被锁，旧栈对它的写入排队，迁移提交后才继续；回填把每一行改写一遍，表在迁移期间暂时接近翻倍，之后由 autovacuum 回收。
- **窗口前**（只读，不阻断升级）：记下 `llm_usage` 的行数和表大小，估迁移时长与磁盘余量：`docker compose exec -T postgres psql -U nexttime -d nexttime -c "select count(*), pg_size_pretty(pg_total_relation_size('llm_usage')) from llm_usage;"`。表很大时把窗口留长一些，并确认数据盘的余量放得下翻倍。
- **回滚**：六个迁移都可逆（§6）。goal 0025 要先停内核、清掉等续作的步骤记的 `continues_task_id`，再切回上一版；只回退代码时上一版按全额判预算，见 §6 task 0018 那一行。

### 3.259 授权被收回链就停；没有进展的链通知人；续作复用链上的执行类请求；控制台把续作链显示成一份工作（遗留 1118，遗留 967 阶段 3 的 W3-3c–W3-4；core 0070，task 0022，linkage 0007，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

- **以前**：续作与崩溃重试按请求人的角色重新签 Handle，起作的客户端会话被撤销、或起作用的 API key 被清掉或换掉之后，链照样续、Worker 照样重试。续作链因为没有进展停下时只在审计里记一条，请求人看到的是这一段「已完成」，所有者什么都看不到。目标外续作的下一段看不到链上发过哪些执行类请求，换个幂等键再发就是一条新请求：已经执行的要人再批一次，结果未知的同一个 Operation 可能再做一次。
- **现在**：
  - Task 记下起作时凭的授权：MCP 客户端或服务的会话，或人工通道那把 API key 的 id（core 0070 给 API key 一个随 key 变的 id，task 0022 记来源）。会话被撤销、或此人当前的 key 已不是那一把（被清掉或被 `rotate_api_key` 换掉），续作不再起（`task.not_continued` 的 `authority`：`caller_revoked` / `api_key_revoked`），崩溃重试不再做，Task 按 `worker_failed` 失败（`task.fail` 带 `retryWithheld`）。Worker 起的子 Task 和续作的后继沿用链头的来源（#1801）。
  - 续作链因为交回的清单和上一段一样、或没有进展停下时，请求人和工作区每个在用的所有者各收到一条通知（`task_no_progress`，点开是那个 Task）；段数到上限、准入不过结束的照常交付，不通知（#1804）。
  - 续作的一段在 `get_task` 和 Worker 的上下文里看得到上一段的 `output` 和这条链发过的执行类请求（最新 50 条，带状态，不带参数）。目标外的续作再发上一段发过的同一个执行类请求时，拿回原来那条，不再要人重批；同一个 Operation 有结果未知、还没核对的请求时，新的请求被拒（409 `action_in_doubt`），等人核对（#1805）。
  - 控制台把一条续作链显示成一份工作：任务列表只列最后一段（「分段做 · 第 N 段」，计数算一份），详情有「分段（共 N 段）」表，每段写用量、计入量、交接判定和为什么续或为什么停，被续了的那一段写明结果看最后一段。`get_task` 多 `chain`，`get_task` 与 `list_tasks` 多 `continuedFrom`、`continuedBy`。审计页「任务未续作」按原因写一行，也说得出 `api_key_revoked` 与 `retryWithheld`（#1807）。
- **升级影响**：
  - 改密码会让用 API key 和客户端会话起的链停下，控制台和入口智能体起的链不停（要停用 `cancel_task`）；`rotate_api_key` 不撤销用旧 key 签出的客户端会话，从那种会话起的链换 key 不停，撤销会话才停。收回时正在跑的那一段照常跑完，靠它自己 Handle 的期限与预算兜底（遗留 1119）。
  - 升级前已经在跑、用 API key 起的 Task 记不出来源（key 从来没记过），跨过升级之后重试和续作不做这项检查；客户端会话的来源由 task 0022 补上。
  - core 0070 应用期间 `principals` 整表被锁（每把已签的 key 写一次），旧栈在这期间的认证排队，迁移提交后继续。
  - 对话里一条链仍然每段各发一行进度，没有合成一条（遗留 1121）；列表里一条链的「计入 / 预算」是最后一段的数，全链合计在详情里。没有手工步骤。
- **回滚**（§6 三行）：可以只回退代码。本版起的带来源的 Task，在上一版下它的 Worker 不能再起子 Worker（task 0022 的触发器拒绝，按失败处理）；`task_no_progress` 通知在上一版不显示，下次升级又出现。要连 schema 一起撤，语句在三个迁移的头注释里；linkage 0007 要先删这种通知的行，并删 `schema_migrations` 里 linkage 7 那一行。

### 3.260 Worker 定义可以声明 Token 预算（遗留 967 阶段 4，无迁移，0.70.1 之后的下一版）

> 主机步骤：应用后；维护者本人：是

- **以前**：一个 Worker 的 Task 只能用工作区的 `task.default_token_budget`（默认 200,000）；长一点的活要么调高整个工作区的默认，要么在目标步骤里写 `tokenBudget`，而步骤上的数只能往下压。
- **现在**：`worker` 类定义可以声明 `tokenBudget`（最多 10,000,000），它的 Task 按声明开跑；新配额 `task.max_token_budget`（默认 2,000,000，可设成不限）卡住声明，不卡工作区默认。委派、子 Task、目标步骤、续作的下一段和评估试跑都按这个规则定起步预算，规划器、评审照旧用工作区默认。目标步骤上的 `tokenBudget` 现在取代定义的声明和工作区默认（以前只能往下压），同样不超过上限，再不超过目标剩下的。新版本调高声明算放宽，要确认。控制台：定义编辑器的「Token 预算」（不声明 / 200,000 / 600,000 / 2,000,000 / 自定义），Worker 详情与装包审阅各一行，配额页「声明预算上限」（#1809）。
- **升级影响**：
  - 不声明就没有变化：已有的定义和内置包都没有这个字段（内置包的声明等真实模型数据，遗留 1124）。
  - 以前把每 Task 默认预算压低过的工作区，要同时设一下 `task.max_token_budget`，否则 builder 发布一个带声明的定义，就能让 Task 起步预算到 2,000,000（见下面「应用后」）。
  - 上限设得比每 Task 默认值低时，声明了预算的定义反而拿得少（被压到上限），没声明的仍拿默认值。
  - 定义声明超过上限时，控制台显示声明值，内核按上限给（遗留 1123）。
- **应用后**（只读查看，设不设由维护者定）：在控制台「模型与配额」逐个工作区看「每 Task token 预算」（`task.default_token_budget`）。低于 200,000 的工作区，请维护者决定「声明预算上限」（`task.max_token_budget`）设多少（不设就是默认 2,000,000），由所有者在同一页设；没压低过的跳过。查看与设定都写进升级报告。
- **回滚**：只需回退代码，没有迁移。已发布、带 `tokenBudget` 的定义版本在上一版下按工作区默认开跑，变更分类把它报成认不出的字段，组合候选读不到它；还没发布的这类草稿在上一版发布不了（发布时按严格模式再校验），要去掉这个字段另提一版。内置包不受影响。

### 3.261 内置包 ops-base 第 4 版、knowledge 第 2 版：Fact 只用工作区本体的 LinkType，按嵌入模型分组检索（遗留 968 的内置包一半、遗留 969，无迁移，0.70.1 之后的下一版）

> 主机步骤：应用后；维护者本人：是

- **以前**：两个内置 Worker 的提示词与 Skill 不提工作区本体的词汇，`reject` 模式的工作区里它们自造的 LinkType 全部被拒（词汇段由 #1633 放进 Worker 上下文，§3.227）；ops-base 的说明写「由调用它的助手发起审批」，可入口智能体从不持有执行类能力；knowledge 的 Skill 让 Worker 拿不准就搜全部知识库，嵌入模型不同的知识库放进同一次 `retrieve` 会被 RAGFlow 整个拒绝；两个 Skill 都点名了 worker 模式没有的工具。
- **现在**：
  - 出 ops-base 第 4 版、knowledge 第 2 版。组件、`systems`、`requires` 都和上一版相同，升级时工作区为 Worker 选的门和模型照旧保留，`breaking: false`。
  - Worker 写 `factsToAssert` 只用上下文「Ontology vocabulary」列出的 LinkType，表达不了的写进 `findings`；对要改的系统没有执行类工具时，只在结果里写建议和依据，不写「已经做了」或「已经申请了」。Skill 从上下文的「Relevant facts」开始，再用 Worker 自己持有的观察类门工具核实。kb-retrieval 先调 `kb.list`，按嵌入模型分组，每组单独 `retrieve`，不同组的相似度不比较。
  - ops-base 第 4 版的说明写明：要让平台真的去做，所有者另外发布一个能发起审批请求的 Worker（控制台「从模板创建（ops-runner）」，先改一个不同的名字）。这个模板预填的提示词和 ops-base 第 4 版逐字相同。
  - RAGFlow 预设与打包门的 `retrieve` 描述加一句：一次调用的知识库要用同一个嵌入模型。守卫 `prompt-contract` 也查每个包最新版本的 Worker 提示词与 Skill（#1810）。
- **升级影响**：
  - 新包版本要所有者在控制台升级才生效，不升级就照旧用 ops-base 第 3 版、knowledge 第 1 版。升级后 Worker 定义和 Skill 各出一个新版本。
  - 已经启用的 RAGFlow 门（预设实例和打包门都一样），`retrieve` 的描述不自动更新；新启用的门用新描述。描述不在清单审阅的字段里，门重新宣布清单时不会挂起等确认。不改也行，Skill 里写了同样的内容。
- **应用后**（所有者在控制台做，做不做由维护者定）：在包页把 ops-base 升到第 4 版、knowledge 升到第 2 版，走装包审阅。要验证时：在 `reject` 模式的试验工作区委派一次容器排查，看 Task 结果里有没有被拒的 `factsToAssert` 条目；对嵌入模型不同的两个知识库提一个问题，看 Worker 是否分组检索、没被 RAGFlow 整个拒绝。两项都会调用主机的模型。I-S5-1 在增长的那个工作区（遗留 530），升包之后可以按原计划决定清理、切到 `reject`。结果写进升级报告。
- **回滚**：只需回退代码，没有迁移。旧内核读不到 ops-base 4 和 knowledge 2 的包文件，目录里最新的版本退回 3 和 1；已经升到新版本的工作区，定义和 Skill 已发布在工作区里，照样能用，控制台把这两个包显示成已定制（`customized`）。

### 3.262 ssh 门模板的参数值能截断命令行或被读成选项时，门拒绝（遗留 1006，外部评审 X5，无迁移，0.70.1 之后的下一版）

> 主机步骤：窗口前；维护者本人：否；主机配置依赖：GATE_MANIFEST_FILE

- **以前**：ssh 门把 `command_template` 的参数值用 POSIX 单引号包成一个词。RouterOS 这类设备 CLI 不认单引号，在那里 `'a; reboot'` 是两条命令，`'x disabled=yes'` 是同一条命令的两个参数。§3.240 之后，声明 medium 的 execute 在有人点过一次「总是允许」后，注入的第二条命令不经人就跑；声明 high 的要人批，但审批卡片按 POSIX 的读法看不出第二条命令。模板里单独成词的占位符，值以 `-` 开头会被远端读成选项，`cli` 门拒、`ssh` 门不拒。
- **现在**（#1813）：
  - 门在拼命令之前逐个检查参数值，值里有命令分隔符（§3.240 切段用的那组字符和各种换行）、引号、反斜杠、其他控制字符或空白（含 U+00A0、全角空格），在任何 mode 下都拒绝，走 `operation_refused`（403，释放幂等键），在碰到目标之前。报错只写参数名，不写值。预览也同样拒绝。
  - 模板里不以 `-` 开头的词，填完值以后以 `-` 开头就拒绝；`--count={n}` 这种运维者自己写了选项名的词不受限。
  - 模板里含占位符的词自己加了引号或反斜杠（`"{a}"`、`'{a}'`、`\{a}`），不管值是什么都拒绝。
  - 空白也拒是协调线程 12-18 定的（可撤回），不加按远端配置引用方式的选项。`command_pattern` 绑定不变。
- **窗口前只读核对**（没有 ssh 门的主机跳过）：对每个 ssh 门，在它的 `GATE_MANIFEST_FILE` 指向的清单上跑 `grep -n command_template <清单文件>`。
  1. 占位符所在的词里有引号或反斜杠的，升级后这个 Operation 每次都被拒，窗口前就要把引号去掉。
  2. 对照同一个 Operation 的 `params_schema`，看平时传的值会不会带空格、分隔符、引号、反斜杠、控制字符，或者以 `-` 开头。会的话，所有者改用 `command_pattern` 或收窄 `params_schema`。
  有要改的，把门、Operation 和例子报给维护者决定，改好再升级。
- **升级影响**：以前能跑的一些值现在被拒，例如 `uplink (wan)`、带空格或引号的注释、以 `-` 开头的位置参数。仓库里的打包门、内置包和连接器预设都没有 ssh 绑定，受影响的只有运维者自己写的 ssh 门，随升级重建后生效。升级后在门和内核日志里按前缀 `ssh transport: command rejected` 找这次收紧导致的拒绝。一个词仍能改变命令的意思（RouterOS 上位置参数填 `count=100000` 成了命名参数，`a,b,c` 成了列表），位置参数在 `params_schema` 里用 `pattern` 或 `enum` 收窄；跨词的引号区间还查不到（遗留 1125）。
- **回滚**：只回退代码，回到原来的行为。

### 3.263 以密钥命名的三个治理设置在审计与控制台显示原值（遗留 194，无迁移，0.70.1 之后的下一版）

> 主机步骤：无；维护者本人：否

- **以前**：字段名规则把名字里带 credential、password 的字段整体当成密钥。`create_connection` 的 `credentialKind`、`create_gate_instance`（和管理员提议的条目）的 `credentialMode`、`update_platform_settings` 的 `passwordMinLength` 在审计的参数副本里换成 `[redacted]`，控制台审计页也遮掉，审批时算作疑似凭据、要多勾一次。审计看不出连接用的哪种凭据方式，也看不出口令最短长度改成了多少。
- **现在**：这三个字段取该设置能取的值时照常显示：`credentialKind`、`credentialMode` 是两种凭据方式之一，`passwordMinLength` 是非负整数。审计副本、控制台审计页、审批卡片都显示原值，审批计数不再算它们。取别的值（`credentialMode: "hunter2"`、字符串的 `"12"`）或在密钥字段里面的照旧遮蔽，文本里写出来的这种名值对也照旧按名字遮（#1814）。
- **升级影响**：只影响升级后新写的审计行，`redactedValues` 相应变少；已有的审计行保留 `[redacted]`，不改写。没有手工步骤。升级后想核对的话，新建一个连接或改一次口令最短长度，看审计页那一行显示原值。
- **回滚**：只回退代码，回到原来的遮蔽；新版写下的原值留在那些审计行里。

### 3.264 定时任务发起的运行不能直接访问公网（遗留 1050，外部评审 X8 的前一半，无迁移，0.73.0）

> 主机步骤：窗口前；维护者本人：否

- **以前**：定时任务到点发起的运行没有人在场，它的 Worker 仍能经出网代理访问公网，和有人看着的对话一样。
- **现在**（#1850、#1857）：定时任务发起的每次运行，容器整个断网，出网代理拒绝它的每个请求；到点发起和点「立即运行」都算。经门访问已接入的系统、调用模型、写图都不受影响。建定时任务的表单和确认提议的弹层写明了这一条。允许本人在激活时确认一组域名还没做（遗留 1154）。
- **窗口前只读查询**：列出定时运行访问过的公网主机名（全部历史；每次运行只留最后 200 条出网记录，请求很多的可能漏掉早先的）。**从 v0.70.1 或更早升的跳过这条**：那时还没有定时任务，没有 `triggers` 表，跑了会报 relation does not exist。

  ```sql
  select t.id as trigger_id, t.created_by, e->>'hostname' as hostname, count(*)
    from triggers t
    join goal_runs g on g.workspace_id = t.workspace_id and g.trigger_id = t.id
    join tasks k on k.workspace_id = g.workspace_id and k.goal_run_id = g.id
    join worker_runs w on w.workspace_id = k.workspace_id and w.task_id = k.id
    join activities a on a.workspace_id = w.workspace_id and a.id = w.activity_id,
    jsonb_array_elements(coalesce(a.metadata->'egress', '[]'::jsonb)) e
   where e->>'allowed' = 'true' and e->>'hostname' <> 'example.com'
   group by 1, 2, 3 order by 4 desc;
  ```

  0 行就没有事要做；`example.com` 是容器启动自检自己发的，不算。查出的主机名和 id 只记 `docs/private/`，不写进升级报告。有结果的，把定时任务和主机名报给它的创建人（`created_by`）：升级后那一步抓不到网页，会照实汇报失败或拿不到内容。要继续用的，把那个系统接成门，或改由人在对话里发起。
- **升级影响**（只对 v0.71.0 及以后升上来的主机有意义，更早的版本没有定时任务）：升级那一刻已经在跑的定时任务 Worker，结束之前仍能出公网。要立刻生效，等它跑完，或停掉那次运行再点「立即运行」。
- **回滚**：只回退代码，之后发起的运行又能访问公网；没有数据要处理。介意的先在平台设置里关掉定时任务。

### 3.265 docker 门只改动管理员列出的 compose 项目，没列就都不改（遗留 1153，core 0071，0.74.0）

> 主机步骤：窗口前、应用后；维护者本人：是

- **以前**：docker 门只拒绝带平台 agent 标签的容器。`container.restart`、`compose.up`、`compose.down` 经审批后可以指向主机上任何别的容器，包括平台自己的内核、数据库和主机上的其他服务。门后面的 `docker-socket-proxy-gate` 只按路径和方法过滤，分不出容器，拦不住这件事。
- **现在**：
  - 每次改动（预览和执行都算）之前，门先核对目标属于哪个 compose 项目，不在允许范围就拒绝，不碰目标。平台自己的项目永远拒绝，门从自己的容器读出它，读不出来就什么都不改；不属于任何 compose 项目的容器也拒绝；其余项目只有平台管理员在这个门实例上勾选过的才放行。读取（列容器、看日志等）不受影响，改动照常要审批。
  - 名单存在平台目录的门实例上，门每次改动时向内核现取，改了立即生效；取不到就拒绝。
  - 被拒的请求记为 `failed`，失败原因以 `operation_refused: change_scope_<规则>` 开头，写明是哪一条规则（平台自己的项目、不属于任何项目、没设过名单、不在名单上并列出现有名单）。审批详情按规则说明原因和该找谁，原文在审批历史和审计里。待审批时看不到会不会被拒。
- **已有的 docker 门实例升级后是「没设过」，一切改动都被拒，直到管理员设置。** 迁移不按过去的请求自动填名单：以前批准过一次，不等于管理员同意以后都能改，让机器代填就是替人授权。为了不让它无声失效，没设时控制台有三处提示：平台概览「需要人处理」、集成页门实例那一行的标记、门实例详情顶部的说明和去设置的按钮；被拒的请求也写明原因和去哪里设。
- **窗口前**（只读，不阻断升级）：列出过去让 docker 门改过什么，供管理员决定勾哪些项目：
  ```sql
  begin transaction read only;
  select ar.action_kind, coalesce(ar.params->>'project', ar.params->>'id') as target,
         count(*) as requests, count(*) filter (where ar.status = 'executed') as executed,
         max(ar.requested_at) as last_requested
  from action_requests ar
  join workspace_gate_links l
    on l.workspace_id = ar.workspace_id and l.gatekeeper_object_id = ar.gatekeeper_id
  where l.gate_id = 'gatekeeper-docker'
    and ar.action_kind in ('container.restart', 'compose.up', 'compose.down')
  group by 1, 2 order by last_requested desc;
  rollback;
  ```
  `target` 是项目名（`compose.*`）或容器 id、名字（`container.restart`）。容器还在的话，用 `docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' <id 或名字>` 查它的项目，输出为空就是不属于任何项目，升级后这个门改不了它，要改就先用 compose 起它。没有行就是没用过，应用后那一步可以只确认一次「一个都不许改」。
- **应用后（victor 手动）**：控制台「平台 → 集成 → 门实例」打开 docker 门，在「编辑 → 可以改动的 compose 项目」勾选、保存。候选是门在这台主机上看到的项目，应用后约一分钟内出现。只勾确实要让智能体经审批去重启的；一个都不勾直接保存，就是定为一个都不许改，提示随之消失。
- **升级影响**：升级到设好名单之间，docker 门的改动请求（定时任务和目标里的也算）都会失败，原因如上，设好后重新发起即可。`accept_s2.sh`、`demo.sh` 重启的测试容器搬到自己的 compose 项目 `nexttime-accept-target`，脚本运行期间把这一个项目加进名单，结束、失败、Ctrl-C 或 ssh 断开时取下，原来没设过的恢复成没设过；被 `kill -9` 的那次由下一次运行恢复。
- **回滚**：只回退代码，内核和 `gatekeeper-docker` 一起回退（`apply-release.sh` 就是这样做的）。上一版内核不认新门登记时多出的字段，只回退内核会让 docker 门登记被拒（400），约几分钟后显示失联。回退后回到以前的行为：门又能改任何非 agent 容器，名单不再起作用但留在表里，下次升级继续用。

### 3.266 入口智能体的编排说法更新，已有工作区要自己采用（遗留 1162，无迁移，0.74.0）

> 主机步骤：无；维护者本人：否

- **以前**：入口模板写的是「三档」，多步的事第一次先委派，和目标执行的规则不一致。
- **现在**：模板写成四种做法：直接观察、委派一件事、提议目标、按已发布的流程提议目标。有先后依赖的多步，第一次做也提议成目标；要审批、跨几个门、跑得久的一件事仍是一次委派。没有新增能力、工具或授权。
- **升级影响**：升级后新建的工作区直接用新模板；已有的不自动变。工作区所有者在控制台「能力目录」打开入口定义，页面会提示「与平台自带的入口模板不同」，在那里看差异、生成草稿（构建者也可以），由所有者发布后生效。草稿会用模板替换掉工作区自己改过的提示词和能力，改过的先看差异、在草稿里补回来。不采用也不会出错，只是继续用旧说法。
- **回滚**：代码回退不影响已发布的入口定义；要用回旧说法，按上一个版本的内容再发布一版。

### 3.267 一条巡检的编号改名，自己配过告警的部署要跟着改（遗留 1165，无迁移，0.74.0）

> 主机步骤：无；维护者本人：否

- **变了什么**：`/internal/metrics` 的 `nexttime_invariant_violations` 里，「自接入门的地址与它的连接一致」这条检查的标签从 `invariant="I-A1"` 改成 `invariant="I-GA1"`。同一个编号还出现在另外两处，也一起改：内核日志 `invariant check violated` 的 `invariant` 字段，和管理员智能体读的 `platform_state_invariants` 结果里的 `checks[].invariant`。检查的内容、频率和其他标签不变。
- **谁要改**：只有自己按 `I-A1` 配了告警、看板或采集规则的部署，按指标标签配的和按内核日志字段配的都算；仓库自带的脚本和手册都没有按它读。
- **不改会怎样**：旧标签的序列和旧编号的日志升级后不再出现，按它们配的告警会静默，不会报错。
- **核对**：升级后 `/internal/metrics` 有 `I-GA1`、没有 `I-A1`，数值与升级前的 `I-A1` 相同。
- **回滚**：退回旧版本，编号自动变回 `I-A1`。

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
