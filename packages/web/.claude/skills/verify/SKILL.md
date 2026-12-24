---
name: verify
description: 验收控制台改动（packages/web、design-system）：在跑着的整套服务上按用户的路点一遍，明暗与宽窄都看截图，跑受影响的旅程，修掉问题再看一次。
---

# 验收控制台改动

通过的标准和起栈的命令在仓库根的 [`.claude/skills/verify/SKILL.md`](../../../../../.claude/skills/verify/SKILL.md)，先读它。
完成标准是 [`docs/console-usability-dod.md`](../../../../../docs/console-usability-dod.md) 的六条底线和 11 条，这里不重复。

## 看哪一份构建

`up` 起的是正式构建（改完只重建它：`up caddy`），走 caddy，带内容安全策略，和 CI、主机一样。边改边看可以另开 vite dev，但最后一遍要在 `up` 的栈上看：
有的问题只在正式构建里出现。

## 1. 走用户的路

- 改动影响哪条旅程，就跑哪条：`node scripts/local-stack.mjs e2e journeys/11 goals.spec.ts`。旅程列表与各自走什么在
  [`e2e/journeys/README.md`](../../../e2e/journeys/README.md)。
- 新增或改变的动作要有 spec 走到它：先写、看它红，再实现。规矩（按角色和标签定位、从 `e2e/lib/test.ts` 取 `test`）
  在 `docs/testing.md` §4a，CI 的守卫会查。
- 页面和文案的门：`node scripts/local-stack.mjs e2e 00-gates/content.spec.ts`（无障碍与文案扫描，浅色）。
- 截图基线在本地比不了（字体渲染和 CI 不同），`e2e` 会略过它。界面有意变了，按 `docs/runbooks/web-console.md`
  「UX 门槛与旅程测试」在 CI 上重出基线，并逐张看过再提交。

## 2. 自己看

```bash
node scripts/local-shot.mjs /tmp/shots '#/work/goals' '#/work/approvals'
node scripts/local-shot.mjs /tmp/shots --as admin '#/platform/overview'
```

每张都打开看，不只看脚本报的数。脚本报出的横向滚动、裁掉的字、报错、403、对比度，分清是这次带来的
还是原来就有的，这次带来的都要清掉。宽表格可以横着滚，页面和列表栏不行。

要点几下才到的状态（弹层、出错、空、加载中），写一个仓库外的临时脚本，从 `scripts/local-shot.mjs` 引 `launch`、`signIn`、`openPage`。

容易漏的地方，都是真的漏过的：

- 出错态和空态，不只看有数据的样子。
- 很长的名字；往输入框里粘一条长 URL 和几行文字，在 390 宽下看。
- 768 和 1280，不只两头。
- 键盘走一遍：焦点去了哪，关掉弹层后回到哪。
- 换低权限的角色看同一页（`--as operator`）：没有 403，也没有点了必然被拒的按钮。更低的角色由 `journeys/08` 逐页走。
- 页面开着时状态变了：从另一处改掉它（`cap`），不刷新，页面自己跟上，正在打的字没有被冲掉。
- 悬停、选中的那一行，在深色下看。脚本只查静止时的对比度。
- 首屏以下：脚本只截第一屏，长页面要滚下去再看。弹层开着时别用整页截图，它会改窗口大小，把弹层关掉。
- 改了文案：按代码查它在哪几种情况下出现，每一种都读一遍通不通。
- 英文界面（`--lang en`）。

## 3. 修好再看

至少有一轮「看出问题 → 修 → 重新截图」。一处问题都没看出来时，再对着设计稿或 DoD 逐条看一遍，而不是直接收工。
PR 里附 1440 与 390 的截图，含一张出错或空态；做有设计画布的页面时，还要 DoD「实现有设计画布的页面时」要的并排截图。
