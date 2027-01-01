# Runbook：automation（GitHub 自动化一览）

对应交付物：本仓库的 GitHub 自动化补全包——`.github/workflows/{codeql,scorecard,image-scan,release-please,auto-merge,pr-title}.yml`、
`.github/{PULL_REQUEST_TEMPLATE.md,CODEOWNERS}`。已有的 `ci.yml`/`e2e.yml`/`pi-drift.yml` 不在本
文档改动范围内，一并列进下表方便查阅。

本页只做导航——每个 bot/workflow 具体怎么配的、为什么这么配，见对应文件自己的注释；`pi` 相关的
细节见 `docs/runbooks/pi-upgrade.md`，release 相关的细节见 `docs/runbooks/release.md`。

## 依赖更新怎么做（2026-09-25 决定）

不用 bot 做常规版本更新：`renovate.json` 已删除（它的 GitHub App 从未安装，配置从没生效过）；
Dependabot 的 npm 版本更新在这个 pnpm workspace 里会 `ERR_PNPM_OUTDATED_LOCKFILE` 失败，所以也不配
`.github/dependabot.yml`。现在的做法：

- **安全**：仓库 Settings → Code security 的 "Dependabot alerts" 开启——告警是输入；"Dependabot security
  updates"（自动开修复 PR）**保持关闭**（2026-10-02 维护者决定，STATUS 遗留 101：此前本文写着"已开"，实际一直是关的，
  2026-09-28 至 10-01 积了 28 条告警才被人工发现）。做法：每次发版前、每个波次开工时用
  `gh api repos/{owner}/{repo}/dependabot/alerts?state=open --jq 'length'` 看开放告警数，非 0 就按 #371 的方式在同一
  大版本内手工升补丁、跑全套 CI。`auto-merge.yml` 保留不动：开关以后若打开，它开出的 PR 直接按下表分流。
- **常规升级**：按 `docs/convergence-plan-2026-09-25.md` §6 的 W7 波次手动做，分小步、每步跑全套 CI 与截图门槛；
  大版本（TypeScript / React / Biome 等）先出评估报告。
- **第三方镜像**（基础镜像、BuildKit、Dockerfile 前端、SBOM 扫描器、compose 里的 postgres / socket-proxy 等）：全部按 digest
  引用它们在 GHCR 的副本，清单是 `deploy/image-mirrors.json`，`.github/workflows/image-mirror.yml` 负责复制，必过检查
  `quality` 里的 `scripts/guards/image-mirrors.mjs` 保证每处引用与清单同一个 digest、不再出现 Docker Hub 引用（#531）。
  没有 bot 更新它们（Dependabot 告警也不覆盖镜像）：每周 `image-pins` 把每个钉值和上游 tag 当前的 digest 比对，叠加
  钉值与上游新 digest 的 Trivy 结果，有落后或查询失败就开（或原地更新）一个 `image-pins` 标签的 issue，列出新旧 digest、换过去能修掉
  几个漏洞和要改的全部引用；钉值全部跟上后它自己关掉 issue（遗留 181）。升钉仍由人开 PR：改清单的 digest 和全部引用，同一个
  PR，推送顺序见 `image-mirror` 的头部注释；本仓库构建的镜像的安全状况看每周 `image-scan` 的 Trivy 结果。
- **镜像**：`docker-compose.yml` 里的第三方镜像全部钉 digest（2026-09-25 按主机当时在跑的镜像补齐了 pgvector /
  postgres / alpine）；升级时手动换 tag + digest。
- **pi**：永远走 `pi.version` + `docs/runbooks/pi-upgrade.md`，不接受任何 bot 版本更新。

## 一览表

| Bot / Workflow | 用途 | 在哪跑 / 触发时机 | 开出东西之后做什么 |
|---|---|---|---|
| **dependabot[bot]**（仓库原生安全更新，非本仓库 workflow） | 依赖安全漏洞修复 PR；`.github/dependabot.yml` 已删除，所以现在开出来的每一个 dependabot PR 都是这一种，不再有版本更新 PR | 仓库 Settings → Code security 的 "Dependabot security updates" 开关触发（**关闭**，2026-10-02 决定；现在不会开出这种 PR，告警由发版前人工查看），不经过任何配置文件 | 开关打开后：走 auto-merge.yml 分流 |
| **auto-merge.yml** | 给 Dependabot 开出的 PR 分流：patch/minor 且非 pi 依赖 → 打开 GitHub 原生 auto-merge；major 或 pi 依赖 → 打 `needs-review` 标签，不自动合 | Dependabot PR 的 opened/reopened/synchronize | `needs-review` 标签的 PR：人工审查后手动合并。没打这个标签的：不用管——`guards`/`quality`/`test` 三个必过检查跑绿后 GitHub 自动合并（分支保护 + 仓库已开的 `allow_auto_merge`） |
| **ci.yml**（已有，未改动） | `guards`/`quality`/`test` 三个必过检查 | 每个 PR + push main | 红了就修；这是唯一真正门禁合并的地方 |
| **e2e.yml**（已有，未改动） | web 控制台 Playwright e2e | 每个 PR + push main | 红了排查，但**目前不是必过检查**（见文件末尾注释）——稳定几轮之后手动加进分支保护 |
| **pi-drift.yml**（已有，未改动） | 探测 pi@latest 是否会破坏 `@nexttime/platform-extension` | 每晚 + 手动 | 开/更新 `pi-drift` 标签的 issue，见 `docs/runbooks/pi-upgrade.md` §6 |
| **stall-alarm.yml** | 停转告知：main 超过 `cadence.stallAlarmIdleHours`（`docs/state/loop.json`）小时没有新提交、又有本仓库分支开的 PR 在等（含 draft；release-please 的和 fork 来的不算） | 每 6 小时 + 手动 | 开一个 `stall-alarm` 标签、指派给仓库所有者的 issue，只写 PR 号、状态与时长，之后只改时长、不发评论；main 一动或没有在等的 PR 了就自动关，留一句是哪一种。是告知、不要求处理，常见原因是会话的使用额度暂停，见 `docs/runbooks/dev-loop.md` §7 |
| **codeql.yml** | CodeQL 代码扫描（javascript-typescript，默认规则集 + security-and-quality） | push main / 每个 PR / 每周一 | Security → Code scanning alerts 里看；非必过检查 |
| **scorecard.yml** | OpenSSF Scorecard 供应链健康度评分，结果发布到 api.scorecard.dev 并上传到 code scanning | push main / 每周六 | Security → Code scanning alerts；README 的 Scorecard 徽章会显示当前分数 |
| **image-scan.yml** | Trivy 扫描本仓库构建的全部 12 个平台镜像（OS + npm 漏洞，HIGH/CRITICAL） | 每周一 + 手动（`gh workflow run image-scan.yml --ref <分支>`） | Security → Code scanning alerts，按 `image-scan-<镜像名>` 分类查看每个镜像各自的结果；非必过检查，一个镜像扫描失败不影响其它十一个（`continue-on-error` + `fail-fast: false`） |
| **image-pins.yml** | 比对 `deploy/image-mirrors.json` 每个钉值与上游 tag 当前 digest（manifest HEAD，不占 Docker Hub 匿名额度），叠加钉值与上游新 digest 的 Trivy HIGH/CRITICAL 结果 | 每周一 + 手动（`gh workflow run image-pins.yml`）；改清单、该 workflow 或 `scripts/image-pins.mjs` 的 PR 上也跑，只写运行摘要 | 有落后或上游查询失败：`image-pins` 标签的 issue（原地更新，标题写落后几个、失败几个），按 issue 里的引用清单开升钉 PR；全部查到且跟上后自动关闭。查询逐个间隔 1.5 秒，429 / 5xx 按 Retry-After 或 10、30、60 秒退避重试，仍失败的让运行变红；扫描失败只记「not scanned」；非必过检查。升 docker-socket-proxy 的钉值时，规则文件（`deploy/docker-proxy-*/haproxy.cfg.template`）里照抄镜像的那几段要跟着新镜像改，`ci.yml` 的 `docker-proxy` 作业会比出来并打印新镜像的写法 |
| **release-please.yml** | 维护一个滚动的 "chore: release X.Y.Z" PR，合并后打 tag、发 GitHub Release；发版那次随后调用 `publish-images.yml`，再并行调用 `scan-images.yml` 与 `release-channel.yml`（channel 只等镜像推送签名完成，不等扫描） | push main | 见 `docs/runbooks/release.md`——合并那个 release PR 前有一步必须手动做的事（补一次 CI 触发） |
| **publish-images.yml**（S9 D1） | 构建并推送十二个平台镜像到 GHCR（`vX.Y.Z` + `sha-<短提交>`），SBOM / provenance，cosign keyless 签名，Trivy 扫描已推送镜像（只报告）。两段（R-33）：`build-sign` 独占推送与签名权限，只跑构建与 cosign；扫描在 `scan-images.yml`，无推送 / 签名权限，按同一次运行里上传的 digest 扫描（发版时由 release-please.yml 与 release-channel 并行调用，手动补发时由本 workflow 自己调用）；只允许从 `main` 运行 | 由 release-please.yml 在发版时调用；也可手动 `workflow_dispatch` 输入已有 tag 补发 | 主机用 `scripts/pull-images.sh vX.Y.Z` 拉取（`release.md` §3）；某个镜像失败就重跑该 tag 的 `publish-images`，主机期间退回 `build-images.sh` |
| **review-gate.yml** | 把合并门里从 PR 本身读得出的几项算成 PR head 上的提交状态 `review-gate`（`docs/runbooks/dev-loop.md` §3）：席位裁定、热文档、正文的交接一节、标题正文里的内网地址；release-please 的 PR 算的是另一组：手写发版说明、发版阻塞遗留、冻结。跑 main 上的脚本，不检出 PR 的代码 | PR 的推送、转 ready、改标题正文或标签，和每条带裁定行的评论 | 描述里写缺什么（哪个席位、哪一节、哪一行）；`error` 是没读到，重跑那次运行。非必过检查，巡检稳定一周后请维护者设成必过 |
| **pr-title.yml** | PR 标题按 conventional commits 校验 | 每个 PR 的 open/edit/reopen | 非必过检查；标题不合规范改标题重新触发就行 |

## 常见问题

**auto-merge.yml 没有给某个 PR 开自动合并。** 先看这个 PR 有没有 `needs-review` 标签——有就是
故意的（major 或 pi 依赖）。没有标签但也没触发：检查 workflow 运行记录里 `dependabot` job 有没有跑
（`if:` 条件没匹配上：PR 不是 `dependabot[bot]` 开的，或者 PR 头分支不在本仓库里）。

**`needs-review` 标签的 PR 审查后想合并。** 人工审查后直接 `gh pr merge --auto --merge`（三个必过
检查绿了自动合），或者手动合并。不要靠摘标签再 push 一次：`dependabot` job 不看标签，只按
update-type 和依赖名分流，major 或 pi 依赖照样走 `needs-review` 分支，会把标签加回来，不会开自动合并。

**要不要把 `e2e`/`pr-title` 也设成必过检查。** 不是本自动化包决定的——是仓库 Settings → Branches
→ `main` 的分支保护规则里手动加,`e2e.yml` 自己的文件末尾注释里也写了同样的话（等它稳定跑几轮
PR 不 flaky 之后再加）。`pr-title.yml` 设不设为必过看团队要不要真的强制 PR 标题规范；本 PR 默认
不加。
