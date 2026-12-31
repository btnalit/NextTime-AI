## 这个 PR 做了什么

<!-- 一两句话：改了什么、为什么。链接相关 issue/design doc 章节。 -->

## 检查清单

- [ ] **契约快照**：如果改动涉及 capability/event 的 params/result schema（`packages/kernel/src`
      下的 registry），已跑过 `pnpm contract:snapshot` 重新生成
      `docs/contracts/{capabilities,events}.json` 并提交（`docs/wire-contract-conventions.md`
      §5；CI `quality` job 的 `pnpm contract:check` 会在漂移时直接报错）。没有改到 registry 的
      PR 不适用，勾掉即可。
- [ ] **主机验收**：如果改动涉及运行时行为（Dockerfile、`docker-compose.yml`、启动脚本、任何
      `docs/runbooks/host-*.md` 覆盖的服务），已经按对应 runbook 在真实主机上跑过一遍验证，或者
      在下面写清楚为什么不需要（比如纯单测覆盖、没有主机可跑）。
- [ ] **文档**：改了行为但相关 runbook/设计文档还没同步的，本 PR 一并更新；纯代码改动没有文档
      需要同步的，勾掉即可。

- [ ] **控制台**：本 PR 新增或改变了用户可见的能力（capability、配置项、状态、错误）时，控制台里
      有对应的入口和呈现；没有的话，在下面写清理由和跟进 issue。纯后端内部改动勾掉即可。
      先过 `docs/console-usability-dod.md` 的六条底线：不手打能派生或能选的字段 · 没有死路
      （做不了的写明找谁或给出申请）· 没有 403 · 不显示原始 API 名或英文服务端文案 ·
      每个按钮当前角色都用得了 · e2e 走用户的路（交互按角色 / 标签，testid 只圈范围和断言）。
      再对照完整的 11 条逐条自查改到的页面 / 旅程：
      能选不打 · 选项带状态 · zh 无半截英文 / 原始枚举 / 裸 id · 校验就地 + 「还差：…」 ·
      错误有中文标题和下一步 · 加载 / 空 / 错 / 部分四态 · 变更后同页刷新 · 破坏性分级确认 ·
      未设置不偷偷写值 · 当前角色没有死路。
- [ ] **测试覆盖**：新增或改变的每个用户可见动作，在下面列出覆盖它的测试（内核测试、e2e 旅程或 spec）。
      新增或改了 capability 的，同一 PR 更新 `docs/contracts/capability-matrix.yaml`（控制台入口、
      哪些 agent 拿到它当工具；CI `quality` 的 `capability-matrix` 守卫会核对代码）；需要豁免的写明
      理由或遗留编号。e2e 的点击、填写、选择按用户看得见的角色 / 标签定位（`getByRole` / `getByLabel`），
      `data-testid` 只用来圈定范围和断言（`docs/test-coverage-gaps-2026-11-06.md` §5.2）。
- [ ] **e2e 定位器**：本 PR 改了按钮 / 链接 / 标题 / 字段标签等可见文字时，同一提交里已更新
      `e2e/` 下用到它们的定位器；web-e2e 在 PR 头上为绿。
- [ ] **控制台截图**：改到的页面附 1440 与 390 两张截图（含一个出错或空态），贴在下面。

## 风险级与评审

<!-- CI 绿后贴 `node scripts/review-route.mjs --base origin/main` 的前两行（risk、seats），并直接找这些席位评审
     （docs/runbooks/dev-loop.md §3）。席位在 PR 评论里给裁定行；合并线程合并前跑 `node scripts/pr-gate.mjs merge <PR>`。
     席位的意见攒齐了一轮改完，推完只找 `review-gate` 状态里还缺的席位；都通过之后不再推提交。 -->

## 主机验收记录（如适用）

<!-- 跑了哪个 runbook、在哪台主机、关键输出/截图。不适用就删掉这一节。 -->

## 合入后由合并线程写入的状态

<!-- 不改 docs/STATUS.md、docs/development-tasks.md、docs/status-history.md；在这里写合入后要记什么：
     关闭哪条遗留、STATUS 与实现说明里的一两句、发版说明可写的话。没在本 PR 修、又要登记的发现逐条写建议的档：
     「阶段内处理」或「挂起：<一句理由>」（合并线程登记时写成「挂起 <登记那天>：<理由>」）；可选建议只留在评审评论里，不写到这里（docs/runbooks/dev-loop.md §4）。
     纯文档 PR 可以删掉这一节。 -->
