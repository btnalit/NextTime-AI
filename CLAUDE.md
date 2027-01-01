# NextTime-AI — 会话约束（Claude Code 与任何 agent 会话）

## 会话开始

按角色读，不整套读（2026-12-23 量过：照「先读完 STATUS」的旧规则，入口材料约 11 万 token，新线程还没读代码就到了换线程的线）。
本文件每个角色都读全：底线、红线、合并与权限的边界都在这里。

- **作者**（做 `docs/state/stage.json` 队列里的一项）：先跑 `node scripts/task-brief.mjs <任务 id>`，它打印这一项、它等谁、
  点名它的输入行和该读的小节、它要补的验证缺口；照着读那几节。`docs/STATUS.md` 只读 §3「当前波次」，
  `docs/runbooks/dev-loop.md` 读 §2.1–§2.2、§3。上一个线程留了一页交接的，先读它。
- **评审席位**：被评的 PR、`dev-loop.md` §3；本席位留在项目记忆里的评审心得（不入库，开线程时带上，没有就跳过）。
- **合并线程、协调线程、巡检**：`docs/STATUS.md` 与 `dev-loop.md` 全文。
- **不在队列里的工作**，分两种：
  - 要开 PR 的（修一条不在队列里的遗留、跟进 bot 的 PR）：照作者那一档读 `docs/STATUS.md` §3 与 `dev-loop.md` §2.1–§2.2、§3，
    再读 `docs/STATUS.md` 遗留表里那一行和它点到的 `docs/development-tasks.md` 小节；开工前同样先跑 `claims.mjs`。
  - 不开 PR 的（主机会话、一次性的调查）：`docs/STATUS.md` §1、§3，再读与任务相关的 `docs/development-tasks.md` 小节与
    `docs/runbooks/` 对应手册。
- 设计与领域模型见 `docs/graph-ai-middle-platform-design.md`，用到哪一节读哪一节。`docs/STATUS.md` 是"现在到哪了"的唯一入口；
  与代码冲突时以代码为准，并在本次工作里修正它（多线程时写进 PR 的交接一节，见下）。

## 阶段 / 波次结束

- 波次合入、主机验收、发版之后，`docs/STATUS.md` 要更新（状态与证据、波次进度、遗留增删），
  关闭遗留的改动必须落到 STATUS 的遗留表。多线程协作时 `docs/STATUS.md`、`docs/development-tasks.md`、
  `docs/status-history.md` 只由合并线程在随后的成批记录里写（`docs/runbooks/dev-loop.md` §6），
  其他 PR 不改它们，在正文「合入后由合并线程写入的状态」一节写明要记什么、关哪条；
  单会话工作时在紧随的 docs PR 里自己改。
- 实现细节追加到 `docs/development-tasks.md` 对应任务的"实现说明"；评估与反思写
  `docs/retrospective-*.md`，STATUS 只链接不复制。

## 开发闭环

- 角色、交接、遗留分档、记录节奏、巡检与上主机的流程在 `docs/runbooks/dev-loop.md`；提醒线与上限在
  `docs/state/loop.json`。必须每次都发生的事由脚本和 CI 检查，不靠会话记住：
  - 开工前：`node scripts/claims.mjs <遗留号或 C-号>`，已有开放 PR 认领的不重复做；并发怎么定、谁的裁定算数在 dev-loop §2.1；
  - 推送前：按 verify 技能把改动真的跑起来，自己验收到通过（`.claude/skills/verify/SKILL.md`；控制台、内核的做法在
    `packages/web`、`packages/kernel` 下的同名技能）；
  - 开 PR 后：`node scripts/review-route.mjs --base origin/main` 算出风险级与评审席位，直接找这些席位；
  - 合并前：`node scripts/pr-gate.mjs merge <PR>`；合 release PR 前：`node scripts/pr-gate.mjs release <PR>`；
    最后一行是 `RESULT ok` 才合；
  - 主机升级的简报：`node scripts/host-upgrade-brief.mjs --from <主机版本> --to <tag>`，不手数迁移和小节；
  - 巡检：`node scripts/loop-health.mjs`，报告里的「该处理」当场处理或分派，「无样本」不等于正常。
- 不为了触发 CI 推空 commit，也不把 PR 关了再开。
- 被权限检查拦下时，先对照上一次成功的做法（哪个工具、哪条路径），仍不行再上报；不自己加允许规则。
- 出过一次的错，先写成守卫、测试或门脚本里的一项检查；只能靠判断的在手册里写一行并删掉它取代的旧规则。

## 公开仓库红线

- 主机别名、内网 IP 与网段、数据目录与检出路径、密钥、Handle / token、外部系统的 ID 只存在
  gitignored 的 `docs/private/` 与主机 `.env` / `secrets/`；不写进任何入库文件、commit
  message、PR 描述、issue。其中只有内网地址有机器查（树里除 `docs/development-tasks.md` 外的文件、提交信息、PR 标题与正文，`dev-loop.md` §5），而且是推送之后；
  别名、路径、id 和评论、issue 没有东西查，靠自己。推送前、贴正文前跑 `node scripts/guards/red-line.mjs [--text <文件>]`。
- 三条设计底线不可降级：agent / kernel 进程不持凭证；触及有凭证、内部或有状态系统的动作
  必经审批；隔离与审计只增不减。

## 工程约定

- 全 TS pnpm monorepo。改动走分支 + PR，CI `guards / quality / test` 绿后合并；
  Conventional Commits（release-please 据此生成 CHANGELOG 与版本）；单 commit 的 PR 用 squash。
- 线上契约与语义：`docs/wire-contract-conventions.md`；`pnpm contract:check` 校验快照；
  `pnpm ci:guards` 含词表守卫（读 `packages/shared/dist`，先构建 shared）。
- bot PR（release-please）的 workflow 需人工批准后再合并发版；Dependabot 安全更新开关保持关闭
  （2026-10-02 决定），发版前用 `gh api …/dependabot/alerts?state=open` 查开放告警并手工修
  （接口对会话返回 403 时用 `pr-gate release` 的审计代查：`pnpm audit` 加 pi 运行时锁文件的 `npm audit`；
  门只拦 high 及以上，moderate 看两份审计的完整输出手工判断）；常规依赖升级
  不交给 bot，按收敛方案的波次手动做（2026-09-25 决定，Renovate 已移除）。
- 主机应用与验收：按 `docs/runbooks/` 执行，报告进 `docs/host-upgrades/`（主机别名、地址、路径写成占位符，
  账号与工作区写角色名、不写 id 或 id 前缀；密钥类、模型供应商与主机上的实际花费只记 `docs/private/`，维护者 2026-11-27 定；
  测试与 staging 运行的花费金额可以公开，维护者 2026-12-24 定；
  约定见 `docs/host-upgrades/README.md`），不改主机上项目目录之外
  的任何东西，不触碰主机上其他既有服务。
