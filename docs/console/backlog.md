# 控制台适配登记表

> 规则在 [handoff.md](handoff.md)（第 6 节）。这张表回答：哪些已经合入的后端能力还没有控制台入口，哪些前端需要的接口还没有，以及核心侧请前端侧做的其他改动。

## 怎么登记

- 一行一件事，编号 `C-NNN` 从 `C-001` 起递增，不复用。
- **后端 → 前端**：新增或改变了用户可见的能力、配置项、状态或错误的后端 PR，在同一个 PR 里加一行，状态「待适配」。契约和控制台需求写在那个 PR 的正文里，这里只放一句话和链接。同时把能力矩阵里该能力的控制台一栏写成 `console: "none: 待前端适配 C-NNN"`。
- **前端 → 后端**：前端侧缺一个读接口或字段时，加一行，状态「待后端」，写清要什么、给哪一页用。不在前端拼凑。
- 前端适配 PR 合入时，把该行移到「已关闭」，填适配 PR 号。决定不做的也移过去，写理由。
- 核心侧紧急改了 `packages/web` 的，也在这里记一行（方向写「核心侧代改」），让前端侧知道。
- 核心侧需要前端侧做、但不对应某个后端能力的改动（比如为了评审路由拆一个组件），也记一行，方向写「核心侧请求」，状态「待适配」。要先做的在备注里写「优先」。

状态只有四个：待适配、适配中、待后端、已关闭。

已有的欠账不在这里重复登记，它们各有自己的计数：

- 能力矩阵里 `none: 待说明` 的能力（控制台要不要入口还没定）：`docs/contracts/capability-matrix.yaml` 的 `ratchet.console_unexplained`。
- 有控制台入口但 e2e 没走到的写操作：同一文件的 `ratchet.e2e_waived`，清单见 [inventory.md](inventory.md) 第 2 节。

## 进行中

| 编号 | 方向 | 一句话 | 来源 PR | 状态 | 适配 PR | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| C-002 | 核心侧请求 | 工作区挑选器（`lib/users-workspace-picker`）的选项遇到同名工作区时，用 `lib/same-name` 的 `withSameNameId` 在名字后面加上短 id | #1657 | 待适配 | | 现在选项只写名字和用途，工作区名字没有唯一约束，两个同名的分不出来；它用在新用户的默认工作区和「加入工作区」上，选错就是把人加进了另一个工作区。成员和门的挑选器已经这样做了。凭证席位在 #1657 提出 |
| C-003 | 核心侧请求 | 把 `lib/status-tone` 里的 `ACTION_REQUEST_TONES`、`BLAST_RADIUS_TONES`、`OPERATION_MODE_TONES`、`AUTO_APPROVABLE_TONES` 四张表拆到单独的文件，同一个 PR 里把这个文件列进 `docs/state/review-map.json` 的「控制台的审批与授权决定」 | #1657 | 待适配 | | 不必优先。纯拆分，零截图差异。审批页和策略编辑器的影响级别只显示这几张表的字样，不显示原始值，所以改它们要凭证席位看；`status-tone` 整个文件改得太频繁，不能整文件列。凭证席位在 #1657 提出 |
| C-004 | 核心侧请求 | 把 `components/shell/AppShell.tsx` 里 API key 会话下调用 `keepDraftsOf` 的那一处挪进 `session/` | #1657 | 待适配 | | 不急。换人登录时只留本人草稿的这一步是和 `lib/session` 同一道边界，`session/**` 在评审路由的规则里，外壳不在。凭证席位在 #1657 提出 |
| C-005 | 前端 → 后端 | 对话附件：上传、解析、引用出处，人审核后整理进图谱 | — | 待后端 | | 给「对话附件」页。需求见 [backend-requests.md](backend-requests.md) 7.1。P1。契约到之前「＋ › 上传文件」置灰并写明原因 |
| C-006 | 前端 → 后端 | 定时任务：按时间触发，流程与目标类每次建 GoalRun（遗留 10 的 Trigger），审批与目标带来源字段 | #1705（TR1 契约） | 待适配 | | 给「定时任务」页。需求见 [backend-requests.md](backend-requests.md) 7.2。P1。依赖 C-007 送达失败与等审批的提醒。**实现在途**：TR1 合了契约（14 个能力、`trigger.updated` / `trigger.run` 推送、提议卡片、`fromTrigger`，见[设计](../console-backend-followup-design-2026-12-03.md) 5.12）；TR2 接上列表、读、运行记录、预览、增、改、暂停、恢复、解除锁定、删（5.13），平台设置多了总开关和两个上限；TR3 接上到点运行、`run_trigger_now` 和给创建人的三种通知（5.14，`docs/runbooks/release.md` §3.247）；提议与确认由 TR3c 接上，之前返回 501，`prompt` 这一种在 TR3b 之前也返回 501。页面要有「立即运行」按钮和运行记录里的跳过 / 失败原因。页面（含平台设置页的三项）排在控制台栈的导航与设置外壳合入之后，由后端作者做（车道暂停期间） |
| C-007 | 前端 → 后端 | 通知：动态列表、已读、推送（站内最小版） | #1703 | 待适配 | | 给「待办铃铛」页。需求见 [backend-requests.md](backend-requests.md) 7.3。P1。后端是 CB7：`list_notifications`、`mark_notifications_read`、推送 `notification.created`，七种通知见 `docs/runbooks/release.md` §3.245，定时任务的三种（对象是定时任务）见 §3.247；铃铛是改版第 1b 批（#1663，等你决定的铃铛）的一部分，那一层合入后由后端作者接上通知（车道暂停期间），和 C-032 一样排在接手栈之后。偏好与站外送达拆到 C-035 |
| C-008 | 前端 → 后端 | 对话全文搜索（人工通道，只搜有权看的对话） | — | 待后端 | | 给「对话」页。需求见 [backend-requests.md](backend-requests.md) 7.4。P1 |
| C-009 | 前端 → 后端 | 人用表单直接发起目标（现在 `propose_goal` 只开给智能体通道） | — | 待后端 | | 给「目标」页。需求见 [backend-requests.md](backend-requests.md) 7.5。P1 |
| C-010 | 前端 → 后端 | 工作区侧重新启用成员（`disable_principal` 的反向）与移出成员（`remove_membership` 现在只在平台范围） | — | 待后端 | | 给「成员」页。需求见 [backend-requests.md](backend-requests.md) 7.6。P1。也可以定为只在平台侧做，界面照此写明 |
| C-011 | 前端 → 后端 | 工作区侧断开已接入的系统，先预览影响 | — | 待后端 | | 给「系统与访问」页。需求见 [backend-requests.md](backend-requests.md) 7.7。P1 |
| C-012 | 前端 → 后端 | `mark_turn_outcome` 加可选的原因与备注 | — | 待后端 | | 给「对话」页。需求见 [backend-requests.md](backend-requests.md) 7.8。P2 |
| C-013 | 前端 → 后端 | 按对话收窄能用的能力；消息可指定目标 Worker | — | 待后端 | | 给「对话」页。需求见 [backend-requests.md](backend-requests.md) 7.9。P2 |
| C-014 | 前端 → 后端 | 编辑后重发、重新生成（先定对话的分支模型） | — | 待后端 | | 给「对话」页。需求见 [backend-requests.md](backend-requests.md) 7.10。P2 |
| C-015 | 前端 → 后端 | 从文件导入能力包，校验签名 | — | 待后端 | | 给「能力包」页。需求见 [backend-requests.md](backend-requests.md) 7.11。P2 |
| C-016 | 前端 → 后端 | 图谱两点间路径与人工录入事实的人工通道 | — | 待后端 | | 给「图谱」页。需求见 [backend-requests.md](backend-requests.md) 7.12。P2 |
| C-017 | 前端 → 后端 | 成员看自己发起的动作请求（现在 `list_action_requests` 最低是运维） | — | 待后端 | | 给「审批中心」页。需求见 [backend-requests.md](backend-requests.md) 7.13。P1 |
| C-018 | 前端 → 后端 | 登录记录与安全事件的读接口 | — | 待后端 | | 给「平台 · 用户」页。需求见 [backend-requests.md](backend-requests.md) 7.14。P1 |
| C-019 | 前端 → 后端 | 对话、附件、审计的保留期 | — | 待后端 | | 给「平台设置」页。需求见 [backend-requests.md](backend-requests.md) 7.15。P2。审计的保留期只能延长 |
| C-020 | 前端 → 后端 | 单点登录、多因素认证、会话超时 | — | 待后端 | | 给「平台设置」页。需求见 [backend-requests.md](backend-requests.md) 7.16。P1 |
| C-021 | 前端 → 后端 | `audit_query` 与平台审计加起止时间 | — | 待后端 | | 给「审计」页。需求见 [backend-requests.md](backend-requests.md) 7.17。P1 |
| C-022 | 前端 → 后端 | 服务端生成、本身记审计的导出 | — | 待后端 | | 给「审计」页。需求见 [backend-requests.md](backend-requests.md) 7.18。P2 |
| C-023 | 前端 → 后端 | 浏览器会话列表与「登出所有设备」 | — | 待后端 | | 给「设置」页。需求见 [backend-requests.md](backend-requests.md) 7.19。P2 |
| C-024 | 前端 → 后端 | 维护窗口 | — | 待后端 | | 给「平台设置」页。需求见 [backend-requests.md](backend-requests.md) 7.19。P3。先用「公告」 |
| C-025 | 前端 → 后端 | 平台设置的历史版本与回滚 | — | 待后端 | | 给「平台设置」页。需求见 [backend-requests.md](backend-requests.md) 7.19。P2 |
| C-026 | 前端 → 后端 | 系统的环境标签，审批规则可按环境写 | — | 待后端 | | 给「审批策略」页。需求见 [backend-requests.md](backend-requests.md) 7.19。P2 |
| C-027 | 前端 → 后端 | `set_agent_profile` 按单个动作排除 | — | 待后端 | | 给「我的智能体」页。需求见 [backend-requests.md](backend-requests.md) 7.19。P3 |
| C-028 | 前端 → 后端 | 成员分组与按组授权 | — | 待后端 | | 给「成员」页。需求见 [backend-requests.md](backend-requests.md) 7.19。P3 |
| C-029 | 前端 → 后端 | 用量与费用趋势（按天、成员、定时任务） | — | 待后端 | | 给「模型与配额」页。需求见 [backend-requests.md](backend-requests.md) 7.19。P2 |
| C-030 | 前端 → 后端 | 邀请链接与批量导入用户 | — | 待后端 | | 给「平台 · 用户」页。需求见 [backend-requests.md](backend-requests.md) 7.19。P2 |
| C-031 | 前端 → 后端 | 平台用量按天，可按工作区、按模型拆分 | — | 待后端 | | 给「平台概览」的费用趋势。需求见 [backend-requests.md](backend-requests.md) 7.20。P2 |
| C-032 | 前端 → 后端 | 「模型与配额」的每工作区日成本一行显示今天已花多少、几点重新算（`list_quotas` 新字段 `used`、`resetsAt`），这一行不限时给所有者一条设上限的提示 | #1698 | 待适配 | | M2：新工作区出厂 $10/天，升级前的工作区由迁移写成不限。编号沿用控制台需求 C-032（配额的已用值与重置时间），后端一半即后端跟进方案的 CB2。需求里并发 Worker 数的当前值这次没做，要的话另起一行。契约见来源 PR 正文「控制台契约」 |
| C-033 | 前端 → 后端 | 平台计数的 7 天前基数 | — | 待后端 | | 给「平台概览」指标块的对比行。需求见 [backend-requests.md](backend-requests.md) 7.20。P3 |
| C-034 | 前端 → 后端 | 能力包版本的预览标识与风险说明 | — | 待后端 | | 给「能力包」的列表和详情（评审 P3-5）。需求见 [backend-requests.md](backend-requests.md) 7.21。P3 |
| C-035 | 前端 → 后端 | 通知：按种类的偏好、免打扰时段、邮件与即时通讯送达 | — | 待后端 | | 从 C-007 拆出：站内最小版（CB7）不含这些，[前后端跟进设计](../console-backend-followup-design-2026-12-03.md) 定为推迟。需求见 [backend-requests.md](backend-requests.md) 7.3 |

## 已关闭

| 编号 | 方向 | 一句话 | 来源 PR | 结果 | 适配 PR | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| C-001 | 核心侧请求 | 把能力目录四个标签的发布确认从 `components/CatalogPage.tsx` 拆成独立文件，评审路由只列这个文件 | #1655 | 已拆到 `components/catalog/PublishConfirm.tsx`：凭据核对、治理字段变更确认、首次发布确认，四个标签确认的是哪份草稿（subject key）和 `publish_*` 带上的确认参数；`review-map.json` 的 `components/CatalogPage*` 换成这个文件 | #1659 | 纯搬运，零断言改动；`publish_*` 调用本身和出错处理仍在各标签里 |
