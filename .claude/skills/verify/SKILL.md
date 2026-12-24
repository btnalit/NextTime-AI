---
name: verify
description: 改完代码、推送之前，在云端会话里把 NextTime-AI 真的跑起来验收自己的改动：起和 CI 一样的整套服务，走用户的路，发现问题就修好再验。改了 packages、gatekeepers、deploy 或 docker-compose.yml 的行为都用它；纯文档改动不用。
---

# 验收自己的改动

目标：在找评审之前，自己先证明这个改动在跑着的系统里做到了它说的事，并且没有弄坏旁边的东西。
单元测试绿、类型检查过，只说明代码自洽，不算验收。

## 怎么算通过

四条都有证据才算：

1. **做到了**：用这项能力真正的使用者的走法（控制台里点、或调接口）走一遍，结果从另一处读回来也对（页面说成功，就去读接口或数据库）。
2. **该拒绝的拒绝了**：没权限的角色、不合法的输入、重复提交，至少试一种和这个改动有关的，看到的是说得清的拒绝，不是报错或默默成功。
3. **检查本身会红**：新写的测试在改动之前的代码上失败过。没有红过的检查不算证据。
4. **旁边没坏**：碰到的包的相关测试和受影响的旅程是绿的。

有一条没过就回去修，修完把受影响的几条重新走，不是只看修的那一处。走不了的那条写明为什么，不写成通过。

## 把系统跑起来

```bash
node scripts/local-stack.mjs up         # 从零约 3 分钟；改了代码再跑一次就换上新的，数据留着，约两分半
node scripts/local-stack.mjs up caddy   # 只改了控制台：只重建它，1 分钟内；内核是 up kernel
node scripts/local-stack.mjs down       # 要一个干净的库时先 down 再 up
```

它执行的就是 `.github/workflows/e2e.yml` 里起栈的那些步骤：同样的镜像、种子数据和账号，模型是假的，不花钱。
容器睡过一阵后栈会停，再跑一次 `up` 就回来。只在云端会话的容器里能用，别处会拒绝。

| 用它做什么 | 命令 |
|---|---|
| 跑一条浏览器旅程或一个 spec | `node scripts/local-stack.mjs e2e journeys/11`（后面接 Playwright 自己的参数） |
| 以所有者或运维的身份调一个能力 | `node scripts/local-stack.mjs cap list_goals '{}' --as operator` |
| 读内核的库 | `node scripts/local-stack.mjs sql "select status from goal_runs"` |
| 看页面：明暗、1440 与 390，带横向滚动、裁字、报错、对比度 | `node scripts/local-shot.mjs /tmp/shots '#/work/goals'`（平台页加 `--as admin`，低权限加 `--as operator`） |

种子里的待审批动作是一次性的：`approvals.spec.ts` 和 `journeys/03` 批掉就没有了，重跑它们之前先 `down` 再 `up`。
整套浏览器测试在本地要十几分钟，平时只跑受影响的，全套留给 CI。

## 按改动选做法

- **控制台**：[`packages/web/.claude/skills/verify/SKILL.md`](../../../packages/web/.claude/skills/verify/SKILL.md)
- **内核、接口、迁移**：[`packages/kernel/.claude/skills/verify/SKILL.md`](../../../packages/kernel/.claude/skills/verify/SKILL.md)
- **两边都改了**：两份都做，最后以控制台的旅程收尾。
- **入口智能体、Worker 容器、出网、门的真实调用**：本地栈用的是假运行时，走不到这些。推上 PR 后手动触发
  `staging`（`real_model` 不勾，不花钱），见 [`staging-rehearsal.md`](../../../docs/runbooks/staging-rehearsal.md) §3.2。
- **要真实模型才看得出的**（提示词、模型会不会选对工具）：PR 阶段跑不了，`staging` 的 `real_model` 只收已在 main 上的提交或发布 tag。
  PR 正文写进「没走的」，合入后按 [`staging-rehearsal.md`](../../../docs/runbooks/staging-rehearsal.md) §4 跑；花的是付费额度，先核余额。

其余的包（llm-proxy、gatekeeper-base、agent-host 等）跑自己的测试，再从用得到它的那条旅程或接口走一遍。

## 收尾

- PR 正文写清走了什么、看到什么、哪条没走和原因，控制台改动附截图。只写真的跑过的。
- 走的过程中发现、但不在这个改动里的问题，照 `docs/runbooks/dev-loop.md` §4 写，不顺手改。
- 这里的命令走不通，就是这个技能的缺陷：在同一个 PR 里修好它。
