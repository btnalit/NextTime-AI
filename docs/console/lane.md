# 8. 控制台车道的会话清单

维护者 2026-12-03 定：两条车道的分工、席位和合并规则写在 `docs/runbooks/dev-loop.md` §2.1、§3。这一页是控制台车道
**每次会话照做的清单**，不靠会话记忆。会话是短命的，记忆会丢；照这一页做，换了会话也能接上。
dev-loop 的规则一改，以 dev-loop 为准，并在同一个 PR 里改这一页。

> **2026-12-04 起控制台车道暂停**（dev-loop §2.1「车道暂停」）。这一页留着，恢复时照做。暂停期间主线车道接手控制台工作，
> 8.2（文档跟着改）与 8.5（栈）照做；8.3 的「代理评审」不用，ux 由主线车道的 UX 席位给；8.4 的合并由主线车道做。
> 8.5 用的 `scripts/stack-advance.mjs` 在 #1689 里，合入之前从那个分支取用。

## 8.1 开工

1. 读 `docs/STATUS.md`：现在到哪了，遗留表里有没有新给控制台车道的。
2. 读 dev-loop §2.1（车道）、§3（交接与合并）、§4（遗留分档）。上次会话之后它们改过的，按新的做。
3. 看谁在做什么：`node scripts/claims.mjs`。控制台车道开着的作者 PR 不超过 3 个（§2.1；重构这一批 #1659–#1679 合完之前除外）。
4. 看 `docs/console/backlog.md`：主线车道交来的「核心侧请求」；我们写过「待后端」的，后端做掉没有。
5. 看自己开着的 PR：新评论、主线席位给的裁定、CI。被 `block` 的或 CI 红的先处理。
6. 要动遗留或 C-号之前跑 `node scripts/claims.mjs <号>`。没人认领就开工，开工就开 draft PR 占号。

## 8.2 改代码时，文档跟着改

同一个 PR 里改：

| 改了什么 | 跟着改 |
| --- | --- |
| 页面、路由、导航、定位器 | `docs/console/inventory.md`（第 1、2 节） |
| 关了或新登了 C-号 | `docs/console/backlog.md` |
| 重构批次的进展 | `docs/console/refactor-plan-2026-11-28.md` 5.3 |
| 搬了文件 | `docs/state/review-map.json` 里的路径、e2e 定位器基线、能力矩阵的控制台一栏（§2.1：评审照路由走） |
| 截图有变化 | 基线只在 CI 上生成（`docs/runbooks/web-console.md`「UX 门槛基线」），下载下来提交；低于阈值的噪声不提交 |
| e2e 定位器变少 | `scripts/guards/e2e-locators-baseline.json` 跟着降，ux 席位就够（§2.1）。只降不升的数（e2e 基线、能力矩阵的棘轮、体积上限）要抬高时，PR 带 `ratchet-raise` 标签，另要 host-ci 席位，这个席位只有主线给得了 |

不改的：`docs/STATUS.md`、`docs/development-tasks.md`、`docs/status-history.md`（合并线程写），`CLAUDE.md`、
`docs/state/` 的规则、CI、守卫与门脚本。要改的写进 PR 正文「合入后由合并线程写入的状态」一节，或在 PR 上评论。
`docs/runbooks/` 下的手册改动要 host-ci 席位，能不碰就不碰；控制台的行为说明写在 `docs/console/`。

## 8.3 开 PR 之后

1. CI 绿后跑 `node scripts/review-route.mjs --base origin/main`，把风险级和席位写进正文。
2. ux 席位：起一个全新上下文的评审代理，评论首行写「代理评审」，只给 `seat=ux` 的裁定行。
   它对别的席位的发现写在「给主线席位的参考」下，不写裁定行。
3. 转 ready。还缺主线席位的，巡检（`loop-health --github`）每天报给主线车道，不用另外催；急的请维护者转告。
4. 正文的「合入后由合并线程写入的状态」写清：要记什么，关哪条遗留，新发现按 §4 给的档。

## 8.4 合并自己车道的 PR

1. 在最新 main 的检出上（不是 PR 分支上）跑 `node scripts/pr-gate.mjs merge <PR>`，最后一行是 `RESULT ok` 才 squash 合并。
   GitHub 不拦不跑门的合并，巡检（`loop-health --github`）会事后查控制台车道合入的 PR 缺不缺主线席位的裁定。
2. 落后 main 时：base 是 main 的 PR，把 main 合进来；栈上的 PR 照 8.5 推进。推进后等 CI 绿，再跑一次门。
3. 合完不写热文档。下一层的 PR 会自动改成以 main 为 base，照 8.5 推进后再合。

## 8.5 栈上的 PR

仓库只许 squash。下一层合入后，main 上多一个提交，它的树就是那个 PR 的 head；上一层的分支里还是原来的提交。
所以：

- **轮到它合的时候才推进**：`node scripts/stack-advance.mjs <分支>` 先空跑，看清楚再加 `--push`。
  不要直接 `git merge origin/main`：两层都改过的文件会冲突，手解冲突就是裁定之后的改动。
- **下层合入之前，不把 main 合进上层**。那样合并提交的第二个父提交不在 main 上，`pr-gate` 认为席位裁定失效。
- **请评审之前，层与层要连好**：改了下层，就自下而上把下层合进每一层。评审之后，只做推进。
- **合并顺序**：下层先合。和栈冲突的独立 PR 排在整个栈后面，作者解决冲突后重新请席位。

## 8.6 会话结束前

- 每个在途 PR 的状态（CI、缺哪些席位、下一步）写在 PR 上，不留在会话里。
- 这次会话发现的问题，按 §4 分档，写进相关 PR 正文的交接一节；新的跨车道需要写进 `docs/console/backlog.md`。
