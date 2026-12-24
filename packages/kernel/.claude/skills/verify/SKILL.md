---
name: verify
description: 验收内核、接口、迁移或 packages/shared 契约的改动：对真实数据库跑相关测试，再在跑着的内核上用真实调用走一遍成功、拒绝和重复，从接口之外核对状态和审计。
---

# 验收内核或接口改动

通过的标准和起栈的命令在仓库根的 [`.claude/skills/verify/SKILL.md`](../../../../../.claude/skills/verify/SKILL.md)，先读它。这里只写内核特有的。

## 1. 对真实数据库跑测试

不设 `DATABASE_URL` 时库测试会被**跳过而不是失败**，输出照样是绿的。看汇总里的 `skipped`，不能拿跳过当通过。

```bash
docker info >/dev/null 2>&1 || node scripts/local-stack.mjs status   # 顺带把 docker 拉起来
bash scripts/test-db.sh
export DATABASE_URL=postgres://nexttime:nexttime@127.0.0.1:55432/nexttime_test
pnpm --filter @nexttime/kernel exec vitest run src/application/goal/   # 改到的目录或文件
```

整个内核套件很慢，交给 CI；本地跑改到的目录，加上依赖它的那几处。同一个库一次只跑一个 vitest：
要并行就给每个进程一个自己的库。

每个新加的判断，单独拿掉一次，看有没有测试变红。新能力的测试在旧代码上怎么写都会红，说明不了里面每个判断都有测试守着。

契约或能力变了，再跑 `pnpm contract:check`（故意改的先 `pnpm contract:snapshot`）和 `pnpm ci:guards`。
给 `resultSchema` 加必填字段时，`packages/web/e2e` 里顶替这个能力的替身也要补上，否则 `web-e2e` 会红。

## 2. 在跑着的内核上走一遍

测试里的内核是拼出来的，这一步看的是装配好的那个。`node scripts/local-stack.mjs up`（改过之后 `up kernel`）之后，用 `cap` 调改到的能力：

- **成功**：结果的形状和契约一致，再用另一个读能力或 `sql` 看到状态真的变了。
- **拒绝**：换 `--as operator`、给一个不合法的输入、从错误的状态发起。看错误码是不是约定的那个，
  而且**业务状态没变**。审计另算：经 Handle 被拒、被门或操作的状态拒绝的，应当多一行 `outcome: 'refused'`；
  人的权限不够和输入不合法不留行。
- **重复**：同一个请求连发两次。带 `idempotencyKey` 的应当指回第一次那个对象，`changed: false`，没有多建一个；状态机的第二次要么没有变化，要么是说得清的冲突。
- **审计**：写操作在 `audit_records` 里有一行，写着谁（`actor_principal_id`）、经什么身份（`acting_through`，`cap` 调的都是
  `person`）、对什么（`resource_id`）；里面没有凭据。
- **日志**：`docker compose -f docker-compose.yml -f deploy/ci/docker-compose.ci.yml logs kernel`，这段时间没有意外的报错。

改了状态机、授权或并发，再试两个请求同时到（两条 `cap … &`）：只有一个成功，另一个是说得清的冲突。
有排队、等审批、定时或认领的，再试等待期间世界变了：权限被收回、对象被停用、内核中途重启，看它接不接得上。

**`cap` 走不到的，靠集成测试**：智能体的 Handle（范围、按成员收窄、替谁做事），以及跨工作区的隔离（`sql` 用的是超级用户，
行级隔离对它不生效；`cap` 的两个账号在同一个工作区）。

## 3. 迁移

- `up` 在已有数据的库上会执行新迁移：先在改动之前的代码上 `up` 并造几行数据，再换到改动后的代码 `up`，看旧数据读得出、写得进。
- 反着走一遍，这是回滚时的样子：新代码写下几行之后，换回改动之前的代码 `up kernel`，用读能力把那几行读出来。
- 全新的库再来一次：`down` 后 `up`。执行过的迁移文件又改了，`up` 会停在 `checksum changed`，也要先 `down`。
- 回滚与可逆性写进 `docs/runbooks/release.md` 要的那张表；从上一发布版升级的整条路径由 `staging` 演练。

## 4. 控制台用得到吗

新增或改变了用户看得见的能力，页面上也要走一遍：[`packages/web/.claude/skills/verify/SKILL.md`](../../../../web/.claude/skills/verify/SKILL.md)。
