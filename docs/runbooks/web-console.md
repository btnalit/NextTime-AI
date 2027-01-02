# Runbook：web-console（工作区控制台的使用与排障）

## 目的

`packages/web` 是设计文档 §7.6 的人类入口：登录、对话、审批队列、任务、连接系统，以及（S3.11/S3.14）治理控制面——成员、访问（Grant）、系统接入、能力目录、模型与配额、审计；加上（S3.13）每用户智能体配置「我的智能体」与 AgentPolicy 编辑器、（S3.12）系统接入的接入向导。本文说明每个页面依赖哪些 capability、各角色能看到什么、以及现场报错时先查什么。构建与上线步骤见 `host-caddy.md` §E8.5（`docker compose build caddy`）。

## 路由（S3.14）

`lib/router.ts` 的 hash 路由，未匹配（含所有 S3.14 之前的旧 hash，如 `#/chats`）一律回落到 `#/work/today`（第 1b 批起，决定 D7；之前是 `#/work/chats`）。没有指定地址的登录落在「今天」；审计员落在「审计」；平台管理员落在平台概览（不变）。S6 起路由只按路径匹配，`?query` 归页面自己读（`#/platform/workspaces?residue=1`、`#/govern/audit?nodeId=…`、`#/work/graph?objectId=…`）：

| 路径 | 页面 | 导航分组 |
|---|---|---|
| `#/work/today` | 今天：问候与提问框（开一个新对话并发出）、等你决定、我的目标、执行就绪、最近对话 | 顶部无标题组 |
| `#/work/chats[/<id>]` | 对话列表 / 对话 | 顶部无标题组 |
| `#/work/tasks[/<id>]` | 任务与定时 | 工作 |
| `#/work/goals[/<id>]`；`#/work/goals?view=results[&period=30\|all]` 是「成效」页签（`get_goal_stats`，构建者起；其中的「模型费用」`get_goal_cost_stats`，只有所有者）；目标详情页的「模型费用」读 `get_goal_cost`，也只有所有者 | 目标 | 工作 |
| `#/work/approvals[/<id>]`、`#/work/approvals?tab=proposals[&item=<段 id>]`、`?tab=requests` | 审批中心（动作、管理员提案、连接申请三个标签） | 审批 |
| `#/work/graph[?objectId&q&type&at]` | 图谱（原生对象浏览器，S6-D；第三方 Explorer 只在 bundle 已构建时作为页头的次要链接） | 工作 |
| `#/settings[/account]`（旧 `#/me/account` 永久保留为别名） | 设置 · 账户：显示名、登录名与平台角色（只读）、我的工作区（各自角色，可就地切换）；API key 会话在这里设密码 | 设置 |
| `#/settings/appearance` | 设置 · 外观：主题（跟随系统、浅色、深色，第 6 批，决定 D6）与界面语言 | 设置 |
| `#/settings/agent`（旧 `#/me/agent` 永久保留为别名） | 设置 · 我的智能体（S3.13：模型/Skills/系统接入/Worker 定义/提示词附加/自动批准低风险，均为 Grant∩Policy 的子集投影；页头写当前工作区与工作区策略上次由谁、何时修改。只管自己的：所有者改别人的在成员详情里，见下一行） | 设置 |
| `#/settings/connections` | 设置 · 连接：我在各系统上的账户（本工作区从平台启用的系统，一行一个，写明用谁的账户；要自己录的在行尾「录入我的凭证」）；给本机的 Claude Code 等客户端签发凭证（所有者签发自己的 Handle） | 设置 |
| `#/settings/security` | 设置 · 安全：密码、绑定 API key、会话凭证（列出与撤销）、这台浏览器登出 / 清除密钥 | 设置 |
| `#/govern/members[/<id>]` | 成员（尾段打开这个成员的抽屉） | 管理 |
| `#/govern/members/<id>/agent` | 某位成员的智能体（第 5 批：所有者从成员抽屉的「实际能做什么」进入，和我的智能体同一个表单；只给所有者，服务凭证与已停用成员不显示表单） | 管理（高亮「成员」） |
| `#/govern/access` | 访问（Grant 矩阵）；已并入系统与授权，旧地址渲染同一页 | 管理（同「系统与授权」） |
| `#/govern/systems[/<gatekeeperId>][?tab=available\|requests]` | 系统与授权（原 Connections 页；健康与 Operation 详情抽屉新增；第 5 批起分成已接入、可启用、连接申请三个标签，不带 `tab` 是已接入） | 管理 |
| `#/govern/catalog[/<tab>]` | 能力目录（operations/workers/skills/procedures 四个 tab，四类定义） | 能力 |
| `#/govern/catalog/installed`、`#/govern/catalog/packs[/<包名>]`、`#/govern/catalog/changes[/<记录 id>]` | 能力包（已安装、可安装、安装记录三个 tab，默认已安装；打开一个包的地址总是 `packs/<包名>`，旧链接照样打开） | 能力 |
| `#/govern/catalog/proposals[/<段 id>]` | 旧地址：替换成 `#/work/approvals?tab=proposals[&item=<段 id>]`（审批中心的管理员提案），返回键不会回到旧地址 | —（审批） |
| `#/govern/evaluation[/<tab>[/<id>]]` | 评测（S10 E3-1a：用例集；E3-1b：用例；E3-2a：单条用例「试跑」与本月评测预算；E3-2b：草稿评测。tab 是 `suites`（尾段为用例集 id）或 `drafts`（尾段为草稿评测 id）或 `holds`（暂停中的封存，所有者与审计员可读），未知 tab 回到用例集并丢掉尾段） | 能力 |
| `#/govern/models` | 模型与配额 | 管理 |
| `#/govern/audit[?nodeId&resourceType&resourceId&actionRequestId&actorPrincipalId&action]` | 审计（explain / reconstruct / audit_query；S6-A 起从任务 / 审批 / 图谱页带入口参数进入） | 管理 |
| `#/platform/integrations[/<gateId>]` | 集成（S6-C：尾段打开该门实例抽屉） | 平台管理 · 接入与模型 |
| `#/platform/overview` | 概览（平台管理的首页） | 平台管理（概览不带组名） |
| `#/platform/workspaces` | 工作区 | 平台管理 · 租户 |
| `#/platform/users` | 用户 | 平台管理 · 租户 |
| `#/platform/models` | 模型与供应商 | 平台管理 · 接入与模型 |
| `#/platform/modules` | 模块 | 平台管理 · 接入与模型 |
| `#/platform/admin-agent` | 管理员智能体 | 平台管理 · 管理员智能体 |
| `#/platform/admin-proposals[/records]` | 管理员提案 | 平台管理 · 管理员智能体 |
| `#/platform/status` | 运行状态 | 平台管理 · 运行与维护 |
| `#/platform/runtime` | 运行层 | 平台管理 · 运行与维护 |
| `#/platform/residue` | 验收残留 | 平台管理 · 运行与维护 |
| `#/platform/settings` | 平台设置 | 平台管理 · 设置与审计 |
| `#/platform/audit` | 平台审计 | 平台管理 · 设置与审计 |

控制台重构第 1 批（`docs/console/refactor-plan-2026-11-28.md` 第 4 节，决定 D1、D8、D9）之后的导航：工作区控制台的侧栏按「人在做什么」分组——工作、审批、能力、管理（原来的「我的」第 2 批并入设置）；平台页面在单独的「平台管理」外壳里，概览之后分租户、接入与模型、管理员智能体、运行与维护、设置与审计五组，顶部有「返回 <工作区名>」。两个外壳之间经页脚的用户菜单切换（平台管理员才有「平台管理」一项）；界面语言与登出 / 清除密钥也在用户菜单里。所有地址不变。

「!」提示（评审第 7 节）：容易误解的设置和字段名旁边有一个「!」按钮，点开或聚焦时是一句不超过 40 个汉字的说明，不带链接；要紧的话仍写在旁边看得见的提示里，「!」只补充。放在：审批详情的影响级别与「代表」、审批策略的「申请人可自批」、我的智能体的模型、能力范围、提示词附加与自动批准低风险、目标的预算、验收与计划版本、配额编辑里每一项的值、服务凭证面板、审计页标题与导出溯源图。只有用 Tab 移到「!」上才随聚焦打开，对话框和抽屉打开时把焦点放在第一个字段而不是它上面。文案集中在 `lib/info-tips.ts`（配额的在 `lib/quotas.ts`），由 `info-tips.test.ts` 一起守住字数与无链接；评审清单里控制台没有的页面（定时任务、对话附件、角色与权限）和页面上已经写明同一件事的行不放，原因列在该文件开头。

第 3 批（重构方案 4.2，决定 D3）：审批中心（第 7b 批前导航里叫「待我审批」）把等你决定的三类事并排成标签——动作（原来的审批队列，组件不动）、管理员提案（原来能力目录里那个标签的同一个组件，第 4b 批起只在这里；原来顶部「另有 N 份管理员提案」的提示改成这个标签）、连接申请（只列待处理的，按提出时间从早到晚，每条链到系统与授权里处理它的地方：完成连接用 `?complete=<id>` 打开，启用平台实例在那里的行上）。每个标签按它自己的读权限出现，只有一个时不显示标签条（操作员只看到动作）。侧栏「审批中心」的角标是三类之和（读屏文字「N 件等你决定」），能力目录不再显示管理员提案的角标。不能决定一条请求的人（成员、构建者、审计员，以及策略不许自批的发起人）在对话里的审批卡和审批详情里有「复制催办消息」：一行文字，写明是什么动作、作用在哪、审批页的完整地址，复制后发给能批的人（评审 P1-9）。所有者完成一条成员提出的连接申请、或启用一个成员申请的平台实例之后，紧接着打开「授权给成员」，系统已锁定、申请人已选好，点「授予」才生效，也可以关掉以后再授（评审 P2-13）。

第 5 批（评审 P1-8、P2-1、P2-6、P2-10、P2-14、P3-8、P3-9）：成员抽屉里改角色按影响分级——凡是让这个人多出一项原来没有的权限的改动都先弹中档确认，列出得到什么、不再能做什么：升一档（尤其升为所有者）、操作员与构建者互换（各自得到批准动作或发布定义的权）、把所有者以外的人改成审计员（审计员只读，但能读整个工作区的审计、溯源和回放）；服务凭证升为所有者仍是不可逆确认；所有者改自己的角色也先确认，写明会失去什么、不能自己改回来，自己那一行事先就有一句说明；只拿走权限的降级直接保存，toast 里有「撤销」，撤销本身要不可逆确认的（服务凭证改回所有者）不给一键撤销（`lib/role-change.ts` 定档与权限清单）。成员抽屉有地址 `#/govern/members/<id>`，刷新和分享后回到同一个人：人不在第一页时自动往后读，读失败在抽屉里给重试；地址里的人不在本工作区时抽屉里写明。目标在等规划器提案时，「接受并继续」是页面唯一的主按钮，操作条里的「继续」退为次要。图谱邻居环不再只靠颜色：节点里有 ✓、!、× 或空心，边是实线、点线、粗线或虚线，节点的可访问名称带新鲜度和事实条数。添加成员被拒时写明是哪个登录名：`user_not_found` 同时说「还没建或已停用」（内核两种情况同一个错误码），平台管理员直接得到去「平台管理 · 用户」的链接；`already_member` 说这个人已经在、去哪里改角色。平台 · 状态的服务健康提示不再显示原始状态值。空列表只建议当前角色做得了的事（成员、系统、目标、安装记录）。代码里整页详情只有目标详情，其他详情是列表旁的窗格或抽屉，沿用列表页的面包屑。

第 5 批 · 系统与授权分段（重构方案 4.5）：页面分成三个标签——「已接入」是每个已接入系统一张卡（健康、Operation、谁能用，授权和撤销都在卡上）；「可启用」是平台为本工作区准备、还没启用的门实例，以及「录入我的凭证」；「连接申请」是成员提的申请队列，只对能提申请或能处理申请的角色显示（审计员看不到这个标签）。标签上带条数，切换写进地址（`?tab=available`、`?tab=requests`，`hrefs.systemsTab`），刷新和分享后回到同一个标签。旧的深链接照旧：`?complete=` 打开连接申请并把地址换成 `?tab=requests`，`?credential=` 打开可启用并换成 `?tab=available`；`#/govern/access` 同页同标签。没有已接入系统时，空状态的「查看待启用的系统」（成员看到的是「查看这些系统」）切到可启用标签。连接申请标题上的角标去掉——条数已经在标签上。

第 4b 批（评审 P2-1、P2-16、P3-5）：能力目录的 Operation 列表上方有筛选条——搜索名称或描述，按系统、模式、影响级别、状态筛选，都在已读到的行上做，不加读请求；某一维所有行都一样时不出那个下拉。列表一次显示 50 条，下面「再显示 N 条」；从链接打开的一行在第一页之外时，列表会延长到它。能力包详情里「依赖的能力包」的就地安装是次要按钮，主按钮只留给这个包自己的安装（列表行本来就没有安装按钮）。预览版能力包的标识要接口给出版本的稳定性，登记为 C-034（`docs/console/backend-requests.md` 7.21），契约到之前不显示。

第 4b 批的信息架构（重构方案 4.2）：能力目录只放四类定义，标签按「跑什么、委派给谁、怎么做、分几步」排成 Operation、Worker、Skill、流程，每个标签是 `components/catalog/` 下自己的文件（第 4a 批拆分）。能力包从能力目录的标签变成「能力」组里自己的导航项，页内原来两个标签，第 14b 批起是三个：已安装（默认）、可安装、安装记录；原来两个地址都不变，旧链接照样打开。管理员提案只在审批中心（第 3 批已有那个标签），能力目录里的那个标签去掉了，旧地址 `#/govern/catalog/proposals[/<段 id>]` 替换到 `#/work/approvals?tab=proposals[&item=<段 id>]`；安装记录里「在「管理员提案」查看」的链接也直接指向审批中心。平台页和提示里写的位置随之改成「能力包」「审批中心 → 管理员提案」。

第 5 批 · 模型与配额（重构方案 4.5）：页头下面是「模型从哪里来」，三层，后一层只能在前一层里选——平台目录（就是本页的「模型」）、本工作区可选（本页的工作区策略；平台管理员在平台 · 工作区、所有者在本页改的是同一份名单 `agent_policies.allowed_models`，两边都只对照目录，后改的为准；所有者还定默认模型）、个人选择（在我的智能体或对话页头选，两处是同一个设置，下一轮起生效）。本页展示的两层标着「本页」；每层链到设置它的地方，打不开的不给链接（平台的两条只给平台管理员）。方案诊断里数的五处，「工作区允许」和「策略上限」是同一份名单，「单次对话」和个人选择是同一个设置（`set_agent_profile`），所以画成三层。

第 5 批 · 成员的智能体（重构方案 4.2）：「我的智能体」只管自己的，页头的成员下拉框去掉了，也不再读成员名单。所有者在成员里打开一个人，抽屉里「智能体」一节链到 `#/govern/members/<id>/agent`：面包屑是 管理 / 成员 / 这个人 / 智能体，标题「<名字> 的智能体」，下面是和我的智能体同一个表单与「当前生效」（`AgentProfileEditor`）。打开自己那一行时链到设置 · 我的智能体；服务凭证没有入口智能体，已停用的成员也不给表单。

第 6 批 · 主题（决定 D6）：设置 · 外观里选「跟随系统」「浅色」「深色」，三张卡各画一个缩小的控制台——不是图片，每个预览自带 `data-theme`，用的就是那套主题的令牌（跟随系统那张一半浅一半深）。选择只存在这台浏览器里（`localStorage` 的 `nexttime.theme`，`lib/theme.ts`），别的标签页跟着变；⌘K 里也能切（列出当前不在用的两个）。实现：`styles/tokens.css` 读 `<html data-theme>`——没有这个属性就按 `prefers-color-scheme`，`light` / `dark` 钉住一个；深色令牌因此写了两份（媒体查询里一份、`[data-theme="dark"]` 一份），`tokens-contrast.test.ts` 断言两份一致。钉住深色时页面不会先闪一下浅色：`public/theme-boot.js` 在 `<head>` 里同步执行、在首帧之前把属性放上去；它是同源的独立文件，因为 CSP 不允许内联脚本（`script-src 'self'`，`deploy/caddy/Caddyfile` 不用改）。顺手修了手机宽度（≤640px）下设置页每一行文字下面的大块空白：行变成纵向后，文字块 16rem 的 flex-basis 成了它的高度。

第 7b 批 · 外壳按设计稿定稿（`docs/console/design-gap-2026-12-23.md` 9.6）：

- 侧栏第一行就是工作区：名字的首字放在方块里，右边两行是名字和你的角色（试验工作区前面加「试验」）。有多个工作区时这一行是按钮，点开是可搜索的列表：最近进过的在前，每个写明你在那里的角色，同名的带短 id；↑↓ 选，回车切换。没有产品名一行。平台管理和设置的第一行写这个外壳的名字。
- 导航改名：待我审批 → 审批中心，成员与授权 → 成员，任务 → 任务与定时；页标题、面包屑和 ⌘K 跟着改，地址不变。
- 连接正常时不显示任何东西。断开超过 1 秒，内容区顶部出一条细横条「连接已断开，正在重连 · 数据可能过时」，恢复后消失；不会自动恢复时（`closed`）写「刷新页面重新连接」。状态本身一直在 DOM 里（`data-testid="ws-status"`，`data-status` 是原始值，屏幕上不可见），e2e 按它等连接。实现在 `components/shell/ConnectionBar.tsx`；占满窗口高度的页（对话、审批中心、任务）用 `--connection-bar-h` 让出横条的高度。
- 用户行两行：名字；角色，平台管理员再加「· 平台管理员」。
- ≤960px：顶栏放菜单、新对话、搜索、铃铛；抽屉按组折叠，当前页所在的组展开，你展开过的组记在这台浏览器里（`nexttime.nav-drawer.open-groups`），收起的组把里面的计数显示在组名旁；每一行不低于 44px。
- 窗口高度不超过 640px 时侧栏行距收紧：1280×560 下所有者的 13 项只有「管理」组的最后两项要滚动。

第 6 批 · 侧栏收起（决定 D8）：宽于 1100px 时，侧栏头部一行末尾的按钮（图标栏形态下在用户头像上方）、⌘\ / Ctrl+\（按键位，也认需要 AltGr 的键盘布局）和 ⌘K 里的「收起侧栏」都能把侧栏收成图标栏、再展开；选择存在这台浏览器里（`nexttime.sidebar.collapsed`）。(960px, 1100px] 一直是图标栏、≤960px 是抽屉，这两档没有按钮、按键也不响应，快捷键列表只在能切换时列出这一项。实现：图标栏的样式原来挂在 `@media (max-width: 1100px)` 上，现在挂在 `.shell` 和 `.sidebar` 的 `data-rail` 上，由 `AppShell` 按「宽度 ≤1100px 或读者收起了」设置——两种进入方式共用一套规则，没有复制。图标栏上每个导航项仍以名称作可访问名称，悬停和键盘聚焦时有提示。

第 2 批（重构方案 4.3，决定 D4）：「我的智能体」「我的账户」离开侧栏，进第三个外壳「设置」，从用户菜单的「设置」进入。设置的侧栏顶部是「返回工作区」（从平台页进来时是「返回平台管理」，回到进来前的那一页），下面五组：账户、外观、我的智能体、连接、安全；我的智能体与连接属于工作区，没有工作区时不出现，连接也不给审计员（`issue_gate_credential_token` 是写能力）。我的智能体与连接的页头写当前工作区，有别的工作区时可以就地「切换工作区…」，页面留在设置里。用户菜单按评审 P1-2 的顺序：身份（显示名、登录名、工作区、角色）、切换工作区…、设置、界面语言、平台管理（仅平台管理员）/ 返回工作区、快捷键、登出。设计稿里「设置」的 ⌘, 没有做：浏览器把它留给自己的设置页。设置页的开关一律是复选框加「保存」（评审 P2-20），没有立即生效的开关。

第 1b 批（决定 D7、D10）：侧栏最上面是不带标题的一组「今天」「对话」，登录默认落在今天。工作区控制台侧栏工作区一行下面（≤960px 在顶栏）有「等你决定」铃铛，数字是等这个人决定的事：动作审批（`list_pending`，运维与所有者）、连接申请（`list_connection_requests{status:'requested'}`，所有者）、管理员提案（所有者，按条数计）、本人发起的目标里等确认或暂停后等本人选择的（`list_goals{onBehalfOf: 本人, status:['proposed','paused']}`：为决定、人工核对目标系统、预算用完、没有进展、权限不够、模型被拒而暂停的都算，本人主动暂停与所有者的锁定不算，见 `lib/decisions.ts` 的 `goalWait`）。点开是最早的 6 条，其余在今天页看全；`lib/decisions.ts` 决定什么算、`hooks/useDecisions.tsx` 读一次给铃铛、今天页和「审批中心」徽标共用。一项都决定不了的角色不显示铃铛。导航计数用同一份数据：审批中心数动作、管理员提案、连接申请，目标数等本人确认或选择的目标（第 7b 批）；评测没有计数，因为铃铛还没有读评测里等人决定的事。

侧栏工作区一行下面是「新对话」（开一个新对话并打开，第 7b 批起对话列表头部不再放一个）、搜索（⌘K / Ctrl+K）、铃铛；平台外壳是「返回 <工作区名>」和搜索，图标栏里三样都只留图标、名字在 Tooltip 里。⌘K 是命令面板：操作（新对话、切换工作区…、界面语言、快捷键）、页面（与侧栏同一份可见规则：角色打不开的页不出现）、工作区（有多个成员资格时；你在这个浏览器里最近进过的排在前面，这份顺序只记你自己的，登出时清掉，遗留 1024）、最近 5 个对话；输入筛选，↑↓ 选，回车执行。用户菜单加了「切换工作区…」（打开面板的工作区列表）和「快捷键」。单键快捷键 N（新对话）与 ?（快捷键列表）只在焦点不在输入框时生效，可在快捷键对话框里关掉（WCAG 2.1.4），选择存在本浏览器。设计稿里切换工作区的 ⌘⇧W 没有做：Chrome 里它关闭整个窗口，页面拦不住。

## 页面与 capability 对照

| 页面 | 读 | 写 | 实时推送 |
|---|---|---|---|
| Chats / Chat | `list_chats{includeArchived?}`（S6-A：默认隐藏已归档，`archivedAt` 字段区分）`get_chat_history` `subscribe_chat`（WS） | `new_chat` `send_chat_message`（S6-A：第一条用户消息自动写 `title`，前 40 字）`stop_agent`（WS）；`archive_chat` / `unarchive_chat` / `rename_chat`（S6-A，member：本人 Chat；owner 可归档他人可见的 Chat；列表 活跃 / 已归档 两个 tab、归档带撤销、内联改名；已归档的 Chat 只读——内核 `send_chat_message` 也 409 `chat_archived`）；头部 `get_agent_profile` / `get_agent_policy` / `list_models` + `set_agent_profile`（W2：在 AgentPolicy 允许范围内切模型，Turn 进行中禁用）；卡片内 `approve{reason?}` `reject{reason?}` `set_auto_approved_action_kind`（HTTP） | `chat.message` `chat.stream` `chat.metadata`（S6-A 起还会推 `{title}` / `{archivedAt}`）`action.updated` |
| Approvals | `list_pending` `get_action` `list_action_requests`（历史 tab；S6-A 起行上带 `decisionReason` / `decidedBy` / `decidedAt`） | `approve{actionRequestId, reason?}`（S6-A C25：`blastRadius = high` 时内核要求非空 `reason`，否则 400 `reason_required`；中低可选）`reject{reason?}` `set_auto_approved_action_kind` | `action.pending` `action.updated` |
| Tasks | `list_tasks` `get_task` `list_worker_definitions`（名字）`list_action_requests{taskId, limit, cursor}`（关联审批，S6-A C28：已决定的也能看到，keyset 加载更多）；Task 的 `observeScope`（S11 GO11）是创建时定下的观察范围，任务详情「概览」的「观察范围」一行列出这个任务的 Worker 只能读取的门（空列表写「不能读取任何门」），不设范围的 Task 没有这一行 | `cancel_task` | `task.updated` `action.pending/updated` |
| 系统接入（`/govern/systems`） | `list_connection_requests` `search{objectType:Gatekeeper}` `search{objectType:Operation}` `get_gatekeeper`（S3.11，健康与 Operation 详情）`list_available_gate_instances`（P-B1，owner） | `request_connection` `cancel_connection_request`（S6-A C26，member：本人的申请；owner：任何申请；仅 `requested` 可取消，否则 409 `illegal_transition`；行上的 取消 按钮经 `ConfirmTier medium`）；"接入一个系统"启动器（S6-C，`components/connect/ConnectSystemLauncher.tsx`）按种类分支：http / mcp 走门宿主实例路径（平台侧建实例 → 测试 → 工作区侧启用 → 导入 → 审核 → 发布 → 授予），ssh / cli 显示打包门部署清单并轮询 `list_gate_instances` / `list_available_gate_instances` 直到 announce`create_connection` `publish_manifest` `connect_gatekeeper` `enable_gate_instance`（P-B1，owner：从平台目录一键启用）`issue_gate_credential_token`（P-B2a，member：已启用实例行上的"录入我的凭证"——浏览器直接把凭证 POST 到门宿主，内核不经手；`credential_mode_mismatch` 内联显示）；接入向导（S3.12，`OnboardingWizard`）额外用 `propose_operation`+`publish_operation`（逐条 Operation 提议重分类，两步，不提供直接改的捷径） | 无 |
| 成员（`/govern/members`） | `list_principals` | `create_principal` `set_principal_role` `rotate_api_key`（仅服务凭证；人类成员的抽屉只有一行说明——人不签发 API key，D-25）`disable_principal` | 无 |
| 访问（`/govern/access`） | `list_grants` `list_principals`（填充成员下拉，无则退化为手填 id）`list_gatekeepers`（S6-A B3：只为把门 id 换成名字） | `grant_capability`（已有）`revoke_capability`（已有）`issue_service_handle`（P-B1，owner：给 service Principal 签外部运行时 Handle，token 只显示一次；S6-A B7：TTL 缺省 30 天、上限来自注册表 schema，能力从 handle 通道清单勾选） | 无 |
| 能力目录（`/govern/catalog`） | `list_operations`（S3.11 新增；D-26：Operation 草稿只列给提案人、builder 和 owner，其他成员只看到已发布 / 已废弃的）`list_skills` `list_procedures` `list_worker_definitions`（均已有）`get_skill_stats{skillId}`（S11 W1a E2-1；builder 起、人工通道，读时聚合、不建表：Skill 详情的「使用情况」，每个被运行加载过的版本一块——运行次数、Task 完成 / 失败 / 取消 / 进行中（Task 按它最后一次运行加载的版本计）、正文到没到 Worker（放进系统提示 / Worker 自己读到 / 没读 / 无法确定，遗留 1238）、达成率（只算请求人确认和平台验收检查，且只算 Worker 拿到过正文的 Task，带样本数，不到 10 个结果时只写个数；是联合归因，写作「所在的对话轮被判达成」；其余的在「未计入达成率」）、代理指标（agent 自报、独立评审）单列、最近使用；可展开按运行环境分段，「环境未知」单独成段，同一段最近 3 个主结果都未达成时在段和版本上标「建议复核」；下面是按 Skill 版本 × Worker 定义版本 × 失败类别 × 拒绝来源分的失败分组。RS4-2：每个版本在达成率上面写「发布时的评测」的结论（只取结论，和达成率并排、不作比较；没有评测过、评测没有给出结果、没有记录各有一句话）。只有数字和这个结论，不链接对话、Task 或目标；成员的详情没有这一节，也不发这个请求）`get_procedure_stats{procedureId}`（S11 W1a E2-2；与 `get_skill_stats` 同一受众和做法：流程详情的「使用情况」，每个用过的版本一块——由它生成的目标数及状态（待确认 / 进行中 / 已结束 / 已取消）、达成率（只算这些目标，看请求人确认和平台验收检查，带样本数，不到 10 个目标时只写个数；记的是目标被判达成，不是流程让它达成）、独立评审单列、agent 自报按这个流程做的对话轮单列（请求人对这些轮的判定也不计入达成率）；可展开按运行环境分组：一个目标的运行环境是它各步骤当前那次尝试用到的全部指纹，完全相同才分在一组，每个指纹都列出来，「环境未知」单独成组，同一组最近 3 个主结果都未达成时标「建议复核」并写明原因；RS4-2：版本块里列出流程自己的每条平台检查（按 key）在已结束的目标里用过几次、开工前第一次看到什么、最后怎样，目标自己加的或改过的合成一行、不写名字；下面是未达成目标的分组：流程的哪一步（按 key）、修订后加入的步骤、目标验收没过、请求人结束或取消，各带步骤失败类别）`find_procedures` 的每条结果带 `outcomes{achieved, total}`（同一版本的主数字，只是提示，不参与排序；agent 也看得到）`list_gatekeepers`（名字）`list_models`（Worker 定义编辑器的模型 datalist） | `publish_operation`/`deprecate_operation`、`publish_skill`/`deprecate_skill`、`publish_procedure`/`deprecate_procedure`、`deprecate_worker_definition`（均已有——两步 propose/publish，控制台不提供"直接改分类"捷径；D-24：builder 起，且只有该行的提案人或 owner 能操作——成员调用是 403 `forbidden`，控制台据此隐藏按钮；别人提议的行是 403 `not_proposer`，只在该行报错、不隐藏自己行上的按钮）；`update_operation_description`（Operation 详情的"编辑描述"）同一规则（遗留 123）；`discard_operation_draft{gatekeeperId, name, version, draftDigest, reason?}`（Operation 草稿详情的"丢弃"，同一规则，草稿转为 `discarded` 留档、不删除，遗留 278；`draftDigest` 取自 `list_operations` 行，草稿在查看之后被原地修订则 409 `draft_changed`，控制台提示并重新读取，「发布」同样必须带上它）；`publish_skill` / `publish_procedure` 带所审的 `version`（详情或编辑器成功态显示的版本），同一 id 下在查看之后有了更新版本则 409 `version_changed`，控制台提示并重新读取（遗留 300）；还必须带所审的 `draftDigest`（取自列表行、`get_skill` 或提议的结果）：草稿被丢弃后同一版本号会被下一份提议复用，所以在查看之后丢弃又重提的草稿是 409 `draft_changed`，什么也不发布，控制台提示并重新读取列表和正文（#764 审查 F1）——`list_operations` 行带 `proposedBy`，按钮只给 owner 和该行提案人的 builder，已知角色低于 builder 时不显示；S6-A A2 编辑器：`propose_skill{skill, skillId?}`（SKILL.md 表单）/ `propose_procedure{procedure, procedureId?}`（类型化步骤）/ `propose_worker_definition{definitionId?, kind, definition}` 新建草稿并从成功态发布——三者的「编辑（新版本草稿）」都是同族下一版本（S11 W1a E2-0；只在已发布的行上；Skill 的新版本沿用原名，换名 409 `skill_name_changed`；族的最新版本还是草稿时 409 `draft_pending`，编辑器的报错可以直接跳到那份草稿）。列表的一行是族里调用方看得到的最新版本，所以族有待审草稿时这一行是草稿：`list_skills` / `list_procedures` 的草稿行带 `inUse`（该族最新的已发布版本，Worker 挂载、目标生成用的都是它），控制台在行上写「v1 已发布（在用）· v2 草稿待发布」，草稿详情写「已发布的 v1 仍在用」并可只读打开 v1（Skill 正文用 `get_skill{skillId, version}` 按版本读）（#764 UX 验收 P2-1）。待审的 Skill / 流程草稿可以「拒绝」：`reject_draft{kind, id, version, draftDigest, reason}`，只有工作区所有者或该族在用版本的提议人能拒绝（族没有在用版本时只有所有者），草稿自己的提议人用「丢弃」；人工通道（agent 不能调用），原因必填并记入审计，`draftDigest` 绑定所审的那份草稿（换了一份是 409 `draft_changed`）；草稿行被删除，在用版本不变，族解除 `draft_pending`、可以再提议下一版本。控制台在别人提议的待审草稿详情上给所有者和在用版本的提议人「拒绝」按钮和原因输入框（E2-0b，#764 审查 F2）。拒绝留下一条只追加的记录（worker/0006 `draft_rejections`，遗留 491）：`list_draft_rejections{kind?}`（人工通道、member 起）只返回调用方自己提议的草稿被拒绝的记录——agent 代人提议的草稿算在它的 Handle 所代表的人名下——每条是哪个族的哪个版本、草稿名（迁移前的拒绝从审计记录回填，没有名字）、谁拒绝、什么时候、原因（疑似凭据读出时遮住），最新的 50 条；Skill 和流程两个标签页的列表下方各有「被拒绝的草稿」一节（没有记录时不显示，「刷新」会重读）。Worker 定义族的规则不同，仍是 E2-0 之前的：`propose_worker_definition{definitionId}` 不检查待审草稿（草稿可以叠在草稿上，`publish_worker_definition{definitionId, version}` 各自按版本号发布）；`definitionId` 必须是调用方看得到的族——没有已发布版本、只有别人私有草稿的族和不存在的 id 一样是 404 `not_found`，不再在这个 id 下建 v1（遗留 492；Worker 定义草稿只有提议人自己看得到），省略 `definitionId` 才是新建族，Skill / Procedure 另有「另存为新的 Skill / 流程」= 复制成新族。Worker（`kind: worker`）的定义可以声明两份约定（S11 GO13）：`inputSchema`（它期望收到的输入）和 `outputSchema`（它报告的结构化结果），写法和步骤的输出约定相同（根是 object、不能用 `pattern`，提议时按字段路径校验，不合法是 400 并标在对应一段）；入口定义不能带。编辑器的表单视图有「输入约定」「输出约定」两段，逐字段编辑或切到 JSON，和定义的 JSON 视图来回切换不丢；Worker 详情逐字段只读列出。约定只是声明：计划步骤的输出只按步骤自己的 `outputSchema` 检查、只有它才能被后面的步骤绑定——目标的「修订计划…」和流程编辑器在步骤选的 Worker 版本声明了输出约定、步骤还没有时给「沿用 Worker 的输出约定」按钮，一键把约定填进步骤（目标里还可「不沿用」，换 Worker 或版本会去掉沿用的那份）；确认卡片和暂停时的步骤卡片对没设输出约定的步骤（`step_output_contract_unused`）和没有输入绑定、输入和输入约定对不上的步骤（`step_input_mismatch`，只说位置和处数、不引用值）给提示，步骤上的标签是提示样式，不是「不会开始」，步骤照常开始。`find_workers` 的每条结果带约定、它声明的每个门对调用方现在是 act / observe / none（带原因）、以及提示 `hints`（近 90 天这个版本的普通 Task：token 中位数和主结果的达成数，各带样本数，少于 5 个标样本不足）——提示不参与排序；找不到时带 `emptyReason`（`no_match` 或 `all_filtered` 及被过滤的计数）。完整的 Worker 使用情况统计和 Worker 详情的「使用情况」是遗留 569。`publish_worker_definition` 只发布引用的东西都在的版本（遗留 302）：Worker 的能力在 Worker 的能力上限内、可作用的门是这个工作区的 Gatekeeper、使用的 Skill 有已发布版本（按 id 或名字）、模型在模型目录里（目录读不到是 503，什么也不发布），否则 400 `unresolved_references`，`details.unresolved` 按字段（`capabilities` / `gates` / `skills` / `model`）一次列出全部没有对应的值，版本仍是草稿；控制台在草稿详情的「发布」旁按编辑器的字段名逐条写明原因和改法（不弹提示），「按这份草稿改一版」打开编辑器，同样的字段标出；这项检查之前已发布的版本不回溯。Skill 详情的「评测」一节（S10 E3-2b）：`list_draft_evaluations{skillId}` 列出这个版本的草稿评测（最多 5 条，各带结论或进度、链接到 评测 → 草稿评测），已发布版本没有评测时整节不显示——评测是给发布的人看的证据，不拦发布；草稿上 builder 起有「评测」按钮，打开对话框：从 `list_eval_suites` 选用例集（`get_eval_suite` 读出用例），机制从该用例集用例的机制名里选或「不指定（跳过机制检验）」，选定后逐阶段列出计划（用例数 × 每组次数 × 两组 = 试跑次数，按本月预算卡的单次估算算费用），剩余预算先扣掉没跑完的试跑（任何评测的）要花的，再看够不够——不够第一阶段时那一阶段标「预算不够」、写明并禁用提交，不够后面阶段时那些阶段标「预算可能不够」、提示到时会被跳过、结论是「没有定论」；提交 `start_draft_evaluation{skillId, version, draftDigest, suiteId, suiteVersion, mechanism?}`：草稿检查不过是 400 `draft_check_failed`，`details.problems` 逐条列在对话框里（像凭据的值、像平台 id 的值、正文过长、和基线没有差别、改动行数超上限、含 canary 或 holdout 用例原文），预算不够第一阶段是 429 `evaluation_budget_insufficient`（带预算、已用、没跑完的试跑约占多少、估算，对话框照这几个数写明原因），预算用完是 429 `evaluation_budget_exhausted`，草稿已变 409 `draft_changed`、已不是草稿 409 `not_a_draft`、已在评测 409 `draft_evaluating`、用例集版本已变 409 `version_changed`（重读用例集），没有用例可跑或机制不对是 409 `conflict`；评测进行中按钮不可用，并提示结束或取消之前草稿不能发布、丢弃或拒绝（`publish_skill` / `discard_draft` / `reject_draft` 此时是 409 `draft_evaluating`），草稿详情的「发布」「丢弃」「拒绝」按钮也不可用、悬停写明原因；有评测在跑时这一节每 3 秒重读，评测结束后按钮和提示随之恢复（#833 UX 验收）。Skill 草稿详情的「发布审阅」（S10 E3-3a，只给能发布这份草稿的人）：`get_skill_publish_evidence{skillId, version, draftDigest}`（人工通道、member 起，服务账号 403，看得到的范围同 `get_draft_evaluation`）只读评测的正是这份内容（版本与内容摘要都相同）的评测：最新结束的一次是证据卡——结论与原因、「评测的正是这份草稿现在的内容」、给出结论的阶段测得的结果、可展开的各用例得分（要确认的用例标出）、两组各阶段合计的通过数、费用与 token 及两组之差，链接到 评测 → 草稿评测；结论是「没有定论」时写「证据不足以证明这份草稿不比基线差」；下面列出同一内容更早的、还有失败要确认的评测（写出要确认的用例名；其余的评测在上面「评测」一节，#842 UX P3-4），以及这个 Skill 其他版本被判「机制未证实 / 有回归 / 差于基线」的评测（最近 10 条），每条写那个版本现在的状态：草稿 / 已发布 / 已弃用（版本仍是被评测的那份内容，草稿摘要相同）、已拒绝，或已丢弃（提案人丢弃或过期）（#842 UX P2-1）；没评测过时写明评测不是发布的前提。「发布」等证据读到后才可用；`publish_skill` 带 `evaluationReview{evaluationId, acknowledgements?}`：`evaluationId` 是证据卡那一次（没有就是 null），之后又有评测结束是 409 `evaluation_changed`（`details.evaluationId`），什么也不发布，控制台提示并重读证据和同一页的「评测」一节；确认框开着时不弹提示，在框里写明变了什么——又有一次评测结束及其结论、或有评测开始了，要确认的失败是否多了——已写的理由保留（#842 UX P3-1、P3-2）；同一内容任一次判「有回归」（输掉的回归用例）或「差于基线」（dev 上草稿通过率低于基线的用例）的评测，其中每条失败都要写理由才能发布——「发布」先打开逐条确认框，按评测分组列出每条用例和两组的次数，理由必填（至多 500 字），漏了是 400 `evaluation_review_required`（`details.items`），确认的不是要确认的失败或重复是 400 `invalid_params`，服务账号带确认是 403；审计记录写证据（`evaluation`：id、结论、原因，以及它在图谱里的那条摘要 Observation 的 `observationId`（S10 E3-3b，这项记录之前结束的评测为 null），没有评测时为 null）和确认的条数（`acknowledgedFailures`），每条理由在 params 里。其他结论只展示、不要求确认；评测只给证据，不替人发布 | 无 |
| 能力包（`/govern/catalog/packs`、`/govern/catalog/changes`，第 4b 批） | `list_packs` `preview_pack_install`（审阅：改动、经过的版本、权限边界项）`list_change_segments` `get_change_segment` `preview_roll_back_change_segment`；管理员提案带来的安装记录另读 `list_admin_proposal_segments`（所有者）只为写出提案标题 | `install_pack{reviewedDigest}` `roll_back_change_segment` `verify_change_segment`（均为所有者、人工通道；见 `operations.md` §14） | 无 |
| 评测（`/govern/evaluation`，S10 E3-1a / E3-1b / E3-2a / E3-2b / E3-2c） | `list_eval_suites` `get_eval_suite{suiteId}`（人工通道、所有人可读，auditor 也可以；agent 和服务账号调用一律 403——用例集不进图谱，`search` / `explain` 读不到，canary 只给人看；详情里的「用例」一节列出用例集现在的用例：标题、分区、dev / holdout，夹具门同步或移除后规则对不上的标「需要处理」）`get_eval_case{suiteId, caseId}`（打开一条用例：输入、按顺序的夹具规则、每条断言一句话；被编辑或退役取代的也读得到）`list_worker_definitions{kind:'worker'}`（钉住的 Worker 名字、新建表单和「换版本」的候选，只列已发布版本）`list_gatekeepers`（「添加夹具门」的候选，已在用例集里的门不列）`list_operations{gatekeeperId}`（添加前预览将冻结的已发布操作；同步前按名字和版本预览新增 / 移除 / 变更）`list_principals`（创建人和变更人的名字）`get_eval_budget`（E3-2a：评测页顶部的「本月评测预算」卡和每条用例的试跑区——本月已用 / 剩余（还有没跑完的试跑时写明其中约多少留给它们——排队和运行中的试跑数 × 一次试跑估算，`committedUsd`）、按最近已判分试跑平均的一次试跑估算、没有价格的试跑数、UTC 月底重置时间；配额键 `evaluation.monthly_cost_budget_usd`，缺省 $10，owner 在「模型与配额」调，不能设为不限）`list_eval_runs{suiteId, caseId?}` `get_eval_run{runId}`（用例详情的「试跑」一节：最新一次整块展示——结论、每条断言按用例的写法和是否成立、按顺序的夹具调用和作答的规则、Worker 的汇报、费用与 token——运行中每 3 秒重读；更早的试跑列在下面，点开替换上面那块。评测任务替评测服务主体运行，只有 owner 能在「任务」里打开它，任务详情标「评测任务」）`list_draft_evaluations{skillId?, suiteId?}` `get_draft_evaluation{evaluationId}`（E3-2b「草稿评测」tab，人工通道、member 起，但只列、只读调用方看得到草稿的那些——草稿的提议人、owner 和 builder，草稿按评测时的内容发布后所有人；看不到的和不存在的一样是 404 `not_found`。列表每行：草稿与基线（新 Skill 的基线是不加载它的 Worker）、结论或状态、用例集与版本、正在跑的阶段或给出结论的阶段、费用、时间。详情：结论和原因（写明由哪个阶段给出）；评测结束后再写一行「提议者的智能体看到的结论」——同一套规则只按 dev 用例重判、不看 holdout，被污染的写作「没有定论」，取消的没有这一行，这项记录之前结束的评测写明智能体读不到它的结论（S10 E3-3b：agent 经 `get_skill_draft_verdicts{skillId}`（Handle 通道、member 起，人也可调）只读到调用方——Handle 上是它代表的人——自己提议的草稿的评测，只列已结束的，最新 20 条，每条只有版本、内容摘要和这个 dev 结论，没有通过数、用例、原因和时间，进行中的不列（否则 agent 反复查就能算出评测跑了多久）；每次结束的评测在图谱里记一条摘要 Observation（结论、草稿摘要、评测 id，不含用例），其来源只对评测服务主体可见，任何人和 agent 都读不到，发布的审计记录引用它）；比较的是什么（用例集、Worker 版本、草稿、基线、机制、两组都加载的其他 Skill，草稿与基线正文可展开）、三个阶段各一张卡——回归检查（每条回归用例每组 2 次，草稿每条通过次数不少于基线，否则「有回归」）、机制检验（选定机制的用例每组共 10 次，草稿全过、基线至多 4 次，否则「机制未证实」；没选机制或没有用例时写明跳过）、确认对比（每条 full 用例每组 3 次，dev 通过率差按 δ = 0.10 和单侧 95% 下界判「优于基线 / 不差于基线 / 差于基线 / 没有定论」，holdout 必须同向）——每张卡写状态、判定规则、启动时的计划（用例 × 每组次数 × 两组 = 次数，估算费用）、两组的通过 / 失败 / 出错 / 作废 / 排队计数（作废 = 取消时还在排队、没有开始的试跑，`voided`，不算出错、没有花费；试跑上标「已作废」）、测得的结果（回归：比基线少的用例和定不下来的用例；机制与确认：通过率只算有结果的试跑，另列没有结果的次数；确认还有通过率差），和用例 × 组矩阵（比基线少的行标「比基线少」，定不下来的标「定不下来」），矩阵每行可「看试跑」逐次打开，内容出现在被点的那一次下面（`get_eval_run{runId}` `get_eval_case` `get_eval_suite`，与单条试跑同一展示）；试跑没有结果（没能启动、中途丢失、被终止或崩溃，或者跑的时候评测服务主体被评测防泄漏暂停——`paused`；超时、没交汇报、用完 token 额度算没通过，不算没有结果）时：一组里超过四分之一，或者它们能改变某条用例或该阶段的判定，该阶段「没有定论」（`errored_trials`）；多于一个运行环境时列出各环境并标「无法比较」，有试跑没有完整上报运行环境（环境指纹无法确定）时提示没法确认两组在同一个环境里，不说「同一个运行环境」。没有草稿评测时，能发起的人看到去能力目录的引导，其他人看到评测由构建者或工作区所有者从 Skill 草稿发起。运行中每 3 秒重读，状态、阶段或费用变了就重读预算卡）`list_eval_seal_holds{status?}`（E3-2c，遗留 514；人工通道，只有 owner 和 auditor：评测防泄漏的拦截能被当成探针逐字试出用例原文，所以替同一个人（或评测服务主体）干活的智能体在 24 小时内（且在上次解除之后）被拦满 5 次时，这个人名下的智能体全部暂停——Handle 的能力调用、启动 Worker、发对话消息和入口智能体的对话轮都被拒绝，403 `evaluation_probe_hold`（WS -32019），文案不说是哪种拦截触发的；评测服务主体被暂停时不能开始试跑或草稿评测，排队的试跑停在队列里，正在跑的试跑被终止；暂停期间跑过的试跑（暂停打开在它结束前、解除在它开始后）记为没有结果（试跑错误 `paused`，「评测防泄漏暂停了评测自己的智能体」），不算没通过，也不以它的汇报判分；目标的步骤在请求人被暂停时不启动尝试，目标暂停为「需要决定」，解除后仍由人恢复。只有能力调用的结果和报错、Worker 的启动输入计数，人自己写的对话消息和入口提示词不计数；每次拦截照旧写 `evaluation.content_withheld`，暂停写 `evaluation.seal_hold_opened`，暂停期间被拒的每一次写 `evaluation.seal_hold_refused`，都不含被拦的内容。评测页预算卡下面的「评测防泄漏暂停了智能体」提示列出每个暂停：谁名下的智能体（评测服务主体写作「评测自己的智能体」，读者自己的写作「你名下的智能体」）、几次被拦及各在哪里（调用结果 / 调用报错 / Worker 启动）、什么时候暂停，以及「在审计里看这些拦截」——打开审计日志，按被暂停的主体和 `evaluation.content_withheld` 过滤；没有暂停时不显示，其他角色不发这个请求。对话里发消息被暂停拒绝时，能读暂停的 owner 和 auditor 在提示里有「去「治理 → 评测」查看暂停」；评测服务主体被暂停时开始试跑或草稿评测的提示写明是评测自己的智能体被暂停、由所有者在「治理 → 评测」解除） | `create_eval_suite{name, description?, workerDefinitionId, workerDefinitionVersion}`（builder 起；Worker 与版本都从下拉里选；名字在工作区里唯一、不区分大小写，重名是 409 `eval_suite_name_taken`，报在名字栏）；其余写操作都带所看的 `suiteVersion`，期间有人改过是 409 `version_changed`，什么也不写，详情重新读取：`repin_eval_suite{workerDefinitionVersion, reason?}`（「换版本」，只能换同一 Worker 的另一个已发布版本）`add_eval_fixture_gate{gatekeeperId}`（把门的名字和现在已发布的操作冻结进来；门没有已发布操作时确认按钮不可用）`sync_eval_fixture_gate{gatekeeperId}`（门的定义变了时才出现「同步」）`remove_eval_fixture_gate{gatekeeperId, reason}`（原因必填；还有用例用它作答时是 409，先编辑或退役那些用例）`add_eval_case{partition, split, mechanism?, title, input, fixtures, assertions}`（「添加用例」，builder 起；分区、dev / holdout、机制名写入后不再改；夹具规则的门和操作从用例集的夹具门里选，条件按操作的参数选或写谓词，「不存在」只对声明了不存在应答的观察操作出现；断言用模板——摘要包含、输出字段等于、调用过、没有调用、至多调用 n 次——或自定义谓词，路径必须从 `result` 或 `calls` 读起）`edit_eval_case{caseId, reason, …内容}`（「编辑」，原因必填；旧的一条退役，新的一条接替它，内容和现在一样时按钮不可用并说明）`retire_eval_case{caseId, reason}`（「退役」，原因必填）；`start_eval_case_trial{suiteId, suiteVersion, caseId}`（E3-2a「试跑」，builder 起：用钉住的 Worker 版本把一条用例跑一次，夹具门由夹具规则作答、不调用真实系统、不能出网，汇报后用断言判分；确认框写明估算费用和本月预算，剩余可能不够时提示「可能稍微超出」；预算用完时按钮不可用并说明，内核在启动前就拒绝——429 `evaluation_budget_exhausted`，什么也不启动，已开始的试跑不会中途停下；用例已退役或钉住版本已不再发布是 409 `conflict`；同时在跑的评测任务受「每用户并发 WorkerRun 数」限制）；看起来像凭据的内容是 400 `credentials_in_text`，报在对应的栏；每次改动用例集版本加 1、留一条变更记录，详情底部按版本倒序列出；`start_draft_evaluation{skillId, version, draftDigest, suiteId, suiteVersion, mechanism?}`（E3-2b，入口在能力目录 Skill 草稿详情的「评测」，builder 起，见能力目录一行）；`cancel_draft_evaluation{evaluationId}`（草稿评测详情的「取消评测」，builder 起，确认框写明已测到的结果保留、没有结论：还没开始的试跑作废，运行中的评测任务被终止，后续阶段不再开始；已结束的是 409 `conflict`）；`release_eval_seal_hold{holdId, reason}`（E3-2c，只有 owner、人工通道：暂停提示里每一行的「解除」，原因必填、记入审计，确认框里有链接，先在审计里看清是哪些调用被拦下；解除后这些智能体恢复运行，计数从解除时重新开始，评测服务主体被解除时排队的试跑开始运行；已解除的是 409 `conflict`，关掉确认框后列表重新读取，不存在是 404 `not_found`） | 无 |
| 模型与配额（`/govern/models`） | `list_models` `get_agent_policy`（S3.13，member 可读）`list_quotas` `list_policies`（S6-B C29：按 `QuotaListEntryWire` / `PolicyWire` 渲染成列，见已知缺口 9；遗留 218：「始终允许」规则显示它允许的版本，定义变了显示「已暂停」，owner 在该行「重新确认」；门已不再提供该 Operation 时显示「已暂停 · 门已不再提供」，owner 只能「停用」；C-032：每工作区日成本一行带 `used` 与 `resetsAt`，写今天已用多少、占上限几成、几点重新算，80% 起提醒色、到线写明当天委派和模型调用被拒，不限时给 owner 一条设上限的提醒）`get_llm_usage_daily`（CB8，只给 owner、人工通道：「用量趋势」卡，近 7 / 30 / 90 个 UTC 日每天的费用或调用次数，不拆或按人、按模型、按定时任务（TR4c，定时任务名链到它的页面，其余调用并成「不是定时任务发起的」一行）拆成排行；平台概览的「费用趋势」是同一组件读 `platform_llm_usage_daily`） | `set_agent_policy`（S3.13，owner——非 owner 只看只读摘要，不渲染可编辑表单） | 无 |
| 审计（`/govern/audit`） | `explain`（已有，member 可用）`reconstruct` `audit_query{filter?, limit?, cursor?}`（S6-A：keyset 分页，`nextCursor` / `truncated`，与平台审计页同形）`export_prov{nodeId | factId | decisionId | activityId, depth?}`（S6-A C27：`nodeId` 与 `explain` 同一种无类型 id，审计页「导出 PROV」用当前溯源或这条记录的决定的 id；「导出当前结果」由前端序列化已加载的记录）`get_action`（`?actionRequestId=` 入口的请求上下文）`list_principals`（actor 选择器，被拒时退化为文本框）（`reconstruct` / `audit_query` 需 auditor） | 无 | 无 |
| 我的智能体（`/settings/agent`） | `get_agent_profile{principalId?}` `get_agent_policy` `list_models` `list_skills` `list_gatekeepers` `list_worker_definitions` | `set_agent_profile`（member 改自己且 policy 允许） | 无 |
| 某位成员的智能体（`/govern/members/<id>/agent`，第 5 批） | `list_principals`（成员名、种类与是否停用）`get_agent_profile{principalId}` 与上一行相同的列表 | `set_agent_profile{principalId}`（仅所有者，内核对别人的 `principalId` 要求所有者） | 无 |
| 工作区（`/platform/workspaces`，P-A2，仅管理员） | `list_workspaces{status?, purpose?, includeExpired?}`（S6-A：页面缺省 `{status:'active', includeExpired:false}`；`?residue=1` = 概览横幅的"残留"预设，读全量、客户端只留已停用 ∪ 已到期 ephemeral）`list_platform_models`（S6-B：读 llm-proxy 重写后的 `models.json`，含控制台新增的供应商——每次调用重读，无需重启）`list_users`（挑 owner） | `create_workspace` `update_workspace` `set_workspace_status` `set_allowed_models`；委托 owner 用 `add_membership{role:'owner'}` / `set_membership_role`；`purge_workspace{workspaceId, confirm?}`（S6-A A1：无 `confirm` = 预览计数 + `service_handle_in_use` 警告 → `ConfirmTier irreversible` 键入名称 + 知情勾选 → `confirm:true`；仅 `purgeable` 且非默认工作区） | 无 |
| 用户（`/platform/users`，P-A1，仅管理员） | `list_users{…, hideResidual}`（S6-A A6：缺省 `true`，可切换）`pendingOnly`（"清理待激活用户"候选） | `create_user` `update_user` `set_user_status`（对自己 409 `self_disable`）`reset_user_password` `merge_user` `set_user_budget`；`purge_user{userIds}`（批量 ≤ 200，`ConfirmTier high`，逐行 outcome） | 无 |
| 模型与供应商（`/platform/models`，S6-B / S7-A，仅管理员） | `issue_llm_admin_token`（5 分钟平台 JWT，每次动作簇取一次、到期前 60 s 内重取）→ 直接调 caddy `/api/llm-admin/providers`（GET 列表：`credentialPresent` 布尔、`credentialSource: console\|env\|none`、`source: file\|store`、`overridesFile`、`lastTest`）——**不经 `/api/cap`**，内核不存供应商记录、不见密钥 | `/api/llm-admin/providers`（POST 新增）`/providers/:id`（PUT 编辑 / 覆盖 yaml 条目 / 停用，DELETE 仅 store 条目）`/providers/:id/test`（一次补全 + 一次工具调用往返）；`/providers/:id/secret`（S7-A，2026-09-22 维护者决定 ①：不走审批）—— `PUT`/`POST` 设置或更换控制台密钥，`DELETE` 清除（回退到 `apiKeyEnv`，详情抽屉里的表单，清除走 `ConfirmTier medium`）；`/model-discovery`（POST：按表单里的上游调一次 `GET <Base URL>/v1/models` 列出真实模型 id；密钥按 R-23 选——表单里输入的密钥只发往表单里的上游、已存控制台密钥只发往原上游、环境变量密钥只发往已配对的上游；不改任何东西，记 `platform.llm_provider_models_listed` 审计）。`/model-probe`（POST：对表单里勾选的至多 6 个模型逐个跑同一套补全 + 工具调用测试，上游与密钥规则同 `/model-discovery`，不存结果，记 `platform.llm_provider_models_probed` 审计）。会调上游的三个接口（`/test`、`/model-discovery`、`/model-probe`）按管理员限流：同时 2 个、再排队 4 个，每分钟至多 60 次上游调用（按最坏情况计：列模型 1、测试 3、探测每个模型 3），超出返回 429 `rate_limited`（`details.retryAfterSeconds`），不调上游，llm-proxy 日志记一行 warn；读上游响应体有上限（测试 / 探测 256 KiB，模型列表 8 MiB）。密钥只收不含空格的可打印 ASCII，表单当场提示；已存的控制台密钥或环境变量 / 密钥文件里的密钥若含空格、全角字符或换行（首尾空白会被去掉），llm-proxy 启动时按供应商记一行 warn（不记值、不阻断启动），转发请求直接返回 502 `upstream_key_invalid`（不调上游），列表返回 `credentialInvalid: true`，供应商卡片显示「密钥含非法字符，请重新填写」。新增表单把输入的 API 密钥在供应商建好后经 `/secret` 写入，并可保存后立即 `/test`；每次供应商变更 llm-proxy 重写 `models.json`（密钥变更本身不重写，之后读到了新的上下文长度才重写）。每个模型的上下文长度、单次最多输出和供应商的自动压缩线（遗留 1193）：管理员填写的随供应商一起写（`models[].contextWindowTokens` / `outputLimitTokens`、`compactAtTokens`，`null` = 没填），生效的值和来源在只读的 `modelLimits[]` 里；规则见 `operations.md`「上下文长度与自动压缩」。`models.json` 重写后，本表下一行的工作区页随之看到新模型 | 无 |
| 图谱（`/work/graph`，S6-D） | `list_types{kind:'object'}` `search{query, objectType?, limit, cursor}` `state_at{objectId, at}`（对象 + 两向全部 Fact；`at` 按页面挂载冻结）`get_object`（邻居名称，去重、并发 4）`list_conflicts{status:'open'}` `explain{nodeId}`（溯源抽屉） | 无 | 无 |
| 集成（`/platform/integrations`，P-B1/P-B2a，仅管理员） | `list_connectors` `list_gate_instances` `get_gate_instance` `list_self_connections` `list_external_runtimes` `list_connector_presets`（S11 P1-F） | `set_connector_mode`（三态 + 按 Operation 禁用；`platform_preset` 现在对 http/mcp 也放开，仅 cli/ssh 仍被拒）`update_gate_instance`（改名 / 启用 / 禁用 / `vetted` / docker 门可以改动的 compose 项目 `changeScopeAllowed`，遗留 1153 / docker 门可以读日志的平台服务 `logScopeAllowed`，遗留 1164）`confirm_gate_manifest`（R-18：已决定的门再 announce 出不同的清单时，详情抽屉列出新增 / 移除 / 变更的 Operation，确认后才生效）`test_gate_instance` `revoke_external_runtime`；门实例 tab 新增"新建门宿主实例"（`create_gate_instance`，http/mcp，从不携带凭证；S11 P1-F：先选「接入什么」，选平台自带的接入预设（如 RAGFlow）只填地址、发 `preset`，`#/platform/integrations?tab=instances&preset=<名字>` 直接打开它，能力包详情里「需要平台接入」且有同名预设的系统对管理员给出这条链接）、详情抽屉的"删除"（`delete_gate_instance`，`gate_in_use` 时提示先禁用）与共享凭证实例的"录入共享凭证"（`issue_gate_host_token` 拿 5 分钟令牌 → 浏览器直接 POST 给门宿主，内核不经手）；P0b 新增"自己接入的门" tab（工作区用 `create_connection` 自接的门，目标与门地址只显示协议、主机和端口；接入包表的"工作区自接"列点数字按接入包筛选）：逐行"暂停"（`suspend_self_connection`，可写原因；暂停后该门每个 Operation 都被拒、观察也一样，并吊销仍在用它的入口 Handle）/"恢复"（`resume_self_connection`） | 无 |
| 侧栏徽标 | `list_pending`（计数） | — | `action.pending` `action.updated` |
| 侧栏工作区名 + 角色徽标 | `get_workspace`（S3.11，`caller` 字段是角色的权威来源，S3.13 起启用） | — | 无 |

所有 HTTP 调用都是 `POST /api/cap/<name>`；WS 为 `/ws` JSON-RPC。凭证有两种（S4.1）：**用户名 + 密码登录**得到的控制台会话 cookie `nexttime_console_session`（HttpOnly，8 小时；每个能力调用带 `X-Workspace-Id` 与 `X-Requested-With: nexttime`，WS `authenticate {workspaceId}`；登出 `POST /api/auth/logout` 服务端吊销），以及登录页折叠项里的 **API key**（`Authorization: Bearer <api key>`，给自动化与过渡期；只存在 `sessionStorage`，关标签页即失效，"Forget key" 立即清除）。登录、绑定 API key、claim、设置 · 安全里改密都走 `/api/auth/*`（`packages/kernel/src/interfaces/http/auth-routes.ts`）；没有初始化路由——`admin` 由 kernel 预置，见"排障"表。

## 内核并行落地：`该能力尚未上线`（历史记录；S6-A0 B6 已删除该识别逻辑）

**S3.11（已合并——PR #100）**：成员、访问、系统接入的 `get_gatekeeper`、能力目录的 `list_operations`、模型与配额的 `list_quotas`/`list_policies`、`get_workspace`（含 `caller` 字段）均已上线，本节以下内容仅作历史记录：这些 capability 曾由一条并行的内核 PR 实现，与 web 半针对同一份契约（`docs/development-tasks.md` §S3.11）各自开发；若内核尚未部署，调用返回 404 `not_found`，控制台用 `lib/errors.ts` 的 `isNotFoundError` 识别并展示"该能力尚未上线"空状态而不是报错或崩溃——这套识别逻辑随 S6-A0（B6）删除：所有并行落地的能力都已上线，`lib/errors.ts` 的 `isNotFoundError` 与 11 处"该能力尚未上线"分支不再存在，`not_found` 一律按普通错误横幅渲染。

**S3.13（已合并）**：`get_agent_profile`/`set_agent_profile`/`get_agent_policy`/`set_agent_policy`（我的智能体、模型与配额页的 AgentPolicy 编辑器）由另一条并行的内核 PR 实现，与本 PR（web 半，`docs/development-tasks.md` §S3.13）针对同一份契约各自开发。同样的 `not_found` → "该能力尚未上线" 识别逻辑覆盖这四个新 capability；`AgentProfilePage` 的自查视图（不带 `principalId`）把 404 视为"未上线"，但 owner 切到别的 principal 查看时的 404 是真正的歧义（未上线 vs. 无此 principal），改渲染成普通错误横幅而不是"未上线"文案——见该组件自己的注释。两条 PR 合并、内核侧部署后，这些页面无需改动即可正常工作。

## 角色与可见性

`get_workspace` 现在把已解析的调用方回传（`caller: {id, role, displayName, kind}`，S3.11 的一次协调追加）——`hooks/useWorkspaceIdentity.ts` 把它当作**权威**角色来源，一旦这次读取 ready 就用 `{kind:'known', role}`。**下方描述的 403/200 推断现在只是 fallback**：`get_workspace` 尚未 ready、或返回 404（内核早于该字段上线）时才会用到。

按钮级别的可见性：成员 / 访问两页的 owner-only 写按钮自 S6-A0（C9）起以 `get_workspace.caller.role === 'owner'` 为准（403 推断只在该读未 ready 时作 fallback）；其余页面仍按**首次 403** 推断（与角色徽标独立，因为具体页面自身的 capability 调用永远是比粗粒度角色标签更精确的证据）：某个 capability 一旦返回 `forbidden`，本会话内它以及注册表里同一 `minRole`（及更高）的 capability 一并视为不可用（`hooks/usePermissions.tsx` 的 `deniedClosure`，按 `@nexttime/shared` 的 `CAPABILITY_REGISTRY` 派生），相关按钮隐藏或替换为说明。

S3.14 起的侧栏角色徽标与"治理"导航分组显隐（第 1 批起"治理"分成"能力"与"管理"两组，规则不变；另外角色已知时，打不开的页面不出现，一组里一项都没有时整组不出现——决定 D9）：角色**已知**（`get_workspace.caller.role`）时徽标直接显示真实角色（复用成员页同一个 `StatusChip machine="role"`，与 owner/builder/operator/member/auditor 同一套色调）；角色仍是**推断**（`lib/role.ts` `inferRole`）时用尽力而为的正面推断——owner-minRole 的 capability 一旦调用成功 → 徽标显示 Owner；operator-minRole 的一旦被拒 → 徽标显示 Member 且"治理"分组隐藏（这是最强的反证：拒绝证明既非 operator 也非 owner）；operator-minRole 成功但尚无 owner-only 被拒的证据 → 显示 Operator+（诚实的区间，而非猜测）；两者都还没有证据 → 显示 "—"（未知）。无论已知还是推断，"治理"分组只在角色被证实为 `member` 时隐藏（`isProvenMember`）；其余情况下**默认展示**给所有人，具体页面按各自 capability 的 403 就地渲染"需要 owner/operator 权限"的说明。

- `member`：Chats / Tasks 正常；Approvals 页显示"需要 operator 角色"的说明（`list_pending` 返回 403 `forbidden`），侧栏不显示徽标；系统接入页可发起 `request_connection`，"Connection requests" 区显示 owner-only 说明；"治理"导航分组一旦角色被证实为 member 即隐藏（在此之前仍可见，进入后各页自行按 403 收窄）。
- `operator`：以上加审批队列、"Always allow this kind"（只在自己能批的门上，遗留 218）、模型与配额页的配额小节。
- `owner`：以上加成员、访问、系统接入全部、能力目录的发布/弃用操作。
- `auditor`：审计页的 `reconstruct`/`audit_query`（`explain` 对所有角色开放）。

## 状态词表

芯片（StatusChip）的颜色与文字来自 `@nexttime/shared` 的枚举（`enums.ts`）与转移表（`transitions.ts`）：ActionRequest 13 态、Task、WorkerRun、ConnectionRequest（`requested|completed|cancelled`）、Publishable（`draft|published|deprecated`）、Grant（`active|revoked|expired`，S3.14 新增）、Role（`owner|builder|operator|member|auditor`，S3.14 新增，非真正状态机，复用同一套色调以保持视觉一致）。内核新增一个状态而 web 没有配色时 `tsc` 与 `StatusChip.test.tsx` 都会失败；线上若出现未知值，芯片以虚线边框 + 原始字符串显示，不会被误染成别的语义。Tasks 页的"Cancel task"只在 `TASK_TRANSITIONS` 有 `cancel` 出边的状态（`running`）下出现。

## 视觉体系 / 令牌（S6-A0）

设计基线是 `docs/console-completion-plan.md` §5.9（已定稿）。实现落点：

- **令牌**：`packages/web/src/styles/tokens.css` 是唯一允许出现颜色字面量与 px 字号的样式表。浅色是默认，深色是 `prefers-color-scheme: dark` 覆盖，两套沿同一令牌名。语义色六类固定映射（observe 青 / 待审批·warn·中影响 琥珀 / 高影响·不可逆·reject·冲突·失败·清除 红 / 已执行·已发布·健康 绿 / 系统·提案·生产·默认 蓝 / 归档·被替代·残留·未测试 灰），对应 `--observe` `--warn` `--danger` `--ok` `--info` `--muted`（各带 `-soft` 底色）。字号刻度 `--fs-11 … --fs-24`，行高 `--lh-tight` / `--lh-body`。主按钮是 ink（`--text`），蓝色 `--accent` 只用于"可以点"。
- **守卫**：`node scripts/guards/css-tokens.mjs`（`pnpm ci:guards` 的一环）扫描 `styles/` 下除 `tokens.css` / `fonts.css` 之外的每个样式表，遇到 `#hex`、`rgb()`/`hsl()`、`font-size: <n>px` 即按 `file:line` 报错。新样式一律写 `var(--…)`。
- **字体**：随包自托管——`styles/fonts.css` 通过 `@fontsource/ibm-plex-sans`（latin 400/500/600）、`@fontsource/ibm-plex-mono`（latin 400/500）、`@fontsource/noto-sans-sc`（unicode-range 切片，400/500）引入，Vite 把 woff2 打进 `dist/assets/`，页面只拉它实际渲染到的中文切片；没有任何外部字体服务（caddy 的 `font-src` 不放行外域）。换字重只改 `fonts.css` 的 `@import` 行。
- **状态芯片**：`lib/status-tone.ts` 是状态 → 色调的唯一映射，S6-A0 起覆盖平台面（用户状态、工作区状态 / 用途、门实例状态 / 健康 / 信任、接入包模式、服务健康、平台角色）与 ActionRequest 的两个治理标量（Operation 模式、影响范围）。`components/platform/` 不再手拼 `chip chip-*`；派生态（`待激活`、`等待宿主接管`）由 `deriveUserStatus` / `deriveGateInstanceStatus` 得出。
- **UI kit**：`ui/RefChip`（id → 名称，配 `useRefNames`）、`ui/ConfirmTier`（低 / 中 / 高 / 不可逆四档确认）、`ui/ApprovalCard`、`ui/ProvenanceChain`、`ui/FollowPill`、`ui/Launcher`（四步接入启动器壳）。`PageHeader` 新增 `breadcrumb` 与 `primaryAction`。
- **壳**（控制台重构第 1 批起）：工作区控制台侧栏 今天与对话 + 工作 / 审批 / 能力 / 管理 四组，平台页面在单独的「平台管理」外壳，个人设置在「设置」外壳（第 2 批；见上文路由表后的说明；可见性规则见"角色与可见性"）；页脚是用户菜单（身份、切换工作区…、设置、界面语言、平台管理 / 返回工作区、快捷键、登出 / 清除密钥，最下一行是内核版本：`platform_overview.version.kernel`，仅管理员会话读取）。连接状态平时不显示，见上文第 7b 批。
- **CSP**（C21）：`deploy/caddy/Caddyfile` 对 SPA 下发严格 `Content-Security-Policy`（`default-src 'self'`；`style-src` 暂含 `'unsafe-inline'`，待内联 `style={{…}}` 清理后收紧；`font-src 'self' data:` 因 Vite 会把 < 4 KB 的字体切片内联成 data URI）与 `Permissions-Policy`；`/explorer/*` 单独一块略宽的策略。改动后用 `caddy validate --config deploy/caddy/Caddyfile --adapter caddyfile` 校验。

## 图谱页（S6-D）

`#/work/graph`（`components/graph/`，`docs/console-completion-plan.md` §5.7 / §12 第 1 项）：原生对象浏览器，替代第三方 Explorer bundle（bundle 作为过渡保留，图谱页头的「在 Explorer 中打开」仅在构建了 bundle 时出现，任何角色都给（Explorer 的接口只要工作区的成员资格）；控制台重构第 5 批之前它是侧栏「工作」组的最后一项）。member 及以上可用——用到的能力全部 `minRole: 'member'`。

- **导航状态全在 hash query**（`lib/graph-route.ts`）：`?objectId=` 深链到一个对象（任何页面的对象 `RefChip` 都可指向它）、`?q=&type=` 是搜索、`?at=` 是「看某个时刻」。刷新、书签、浏览器后退都回到同一视图；`lib/router.ts` 只识别路径，query 由页面自己解析。
- **搜索与浏览（左栏）**：搜索框和类型在一行，没有提交按钮：输入停 0.3 秒或按 Enter 就查，换类型立刻查，改的是当前这条历史记录。`list_types{kind:'object'}` 填类型下拉（失败则退化为手填类型），`search{query, objectType?, limit:25, cursor}` keyset「加载更多」。空关键字是合法的浏览，内核按 `%%` 子串匹配返回最近更新的对象。两栏并排时（961 宽起）第一条自动打开，不抢焦点；读者点过某一行之后，改搜索不再换掉它。更窄时上下排，不自动打开，打开后焦点到对象上，返回时回到原来那一行。列表下面三个折叠：「按关系类型浏览」「整个工作区的冲突」（有过冲突、或没读到时才出现）「新鲜度图例」。
- **对象视图（右栏）**：一次 `state_at{objectId, at}` 同时给出对象（与 `get_object` 同一查询）与触及它的全部事实（双向、完整 `FactWire` 行）。**没有用 `traverse`**：它在线上只返回 id（`{nodes, edges:{linkId, linkType, source, target, depth}}`），没有 `epistemicStatus` / `confidence` / 有效期 / `lastObservedAt`，也没有 `direction` 参数，事实行渲染不出来。`at` 由页面在挂载时冻结一次（`useCapability` 以序列化参数做缓存键），只有刷新、和在这页上改了事实或解决了冲突之后推进（不推进的话，刚作废的事实按旧时刻读还在）；重读时原来的内容留在页面上，展开的组和滚动位置不动，焦点在改过的那一行，那一行没了就到下一行，读失败时在上面说明并能重试；沿轨迹返回先从缓存渲染再后台重验。
  - 头部一张卡：类型、新鲜度、名字，一行写什么时候观测、更新、按什么认身份；右端是「看某个时刻…」（`AsOfPicker`，三个常用时刻加年月日时分下拉，没到的时刻不能选）、刷新和「⋯」（复制对象 ID、隐藏邻居图）。
  - 三个标签：「邻居与事实」「属性」（一行一个，按键名遮盖密钥）「冲突」（涉及这个对象的，在原地对比并解决；没读到时不写条数，里面说明并能重试）。
  - 事实按 链接类型 × 方向（出 / 入 / 自）排，一行两行字：关系、方向、邻居名（点它就走到邻居，并出现返回和轨迹），下面是怎么知道的、多久以前；每行只有一个新鲜度或冲突标记，直接摆着的动作只有「验证」，溯源、附人工确认、取代、作废在行尾「⋯」里（只能溯源时它直接是按钮）。有效期、置信度、记录时间在溯源抽屉里。每组默认 8 行，其余「还有 N 条 X，显示全部」。
  - 邻居图（`lib/graph-ring.ts` 算位置）：最多 24 个邻居，每个是 `role="button"` 的可聚焦节点（Enter / Space 走过去），线的颜色和线型都按该邻居各事实中最差的新鲜度；名字放在没有连线经过的一侧，六个以内写在节点上下。对象栏够宽（760px 起）时与事实列表并排，否则在上面；列表才是完整视图。
- **溯源抽屉**：`explain{nodeId: factId}`（遗留 1 已收窄到该事实自己的 Observation）映射到 `ui/ProvenanceChain`（事实 → 活动 → 来源，原始证据折叠），来源取事实的 `lastObservation.source`，否则取活动的第一条 Observation；人工 / agent `assert_fact` 的事实没有来源段，按"无 Not recorded"显示。"在审计页打开"= `hrefs.audit()` + `?nodeId=<factId>`。
- **新鲜度着色**（`lib/graph-freshness.ts`，S5.2 语义）：`fresh`（窗口内再观测，绿 `ok`）/ `aging`（仍有效但最近观测早于窗口，琥珀 `warn`）/ `unobserved`（人工或 agent 断言、无观测时钟，灰——**有意不告警**）/ `not_reobserved`、`invalidated`、`superseded`（灰）/ `conflict`（在未解决冲突中或 `contradicted`，红 `danger`）。只用这四个语义色。窗口是页面常量 `OBSERVATION_WINDOW_MS = 2 h`——与内核 `ops.collector_silent` 的默认值一致，内核尚未通过能力暴露真实窗口（内核缺口），图例里印出该值。年龄一律相对页面冻结的 `at` 计算，时间旅行时相对所查时刻。
- **冲突标记**：`list_conflicts{status:'open', limit:200}` 一次加载，按 `factAId` / `factBId` 在页面内匹配（能力没有按对象 / 事实过滤，内核缺口）；在对象的「冲突」标签或左栏「整个工作区的冲突」里对比两条事实并解决。
- **名称解析**：`state_at` / `traverse` 只给邻居 id，也没有批量读对象的能力（内核缺口）。页面级缓存（`GraphObjectsContext`）对每个未见过的 id 调一次 `get_object`（去重、并发 4、失败不重试也不报错），搜索结果与聚焦对象直接进缓存；只有渲染出来的行才请求名称，折叠组不花钱。显示名 = `name` / `displayName` / `title` / `label` / `hostname` 属性，否则按已发布本体 `identityKey` 顺序拼身份键值（跳过 uuid 形状的外键），都没有时 `RefChip` 显示灰色裸 id 回退。
- **三态与键盘**：加载 / 空 / 错误沿用 `SkeletonRows` / `EmptyState` / `ErrorBanner`+Retry；结果行、行内动作都是真按钮，邻居名是真链接，SVG 节点可 Tab 到。
- **已知边界**：邻居列表不分页（一个对象的事实一次全拉，超大 hub 靠分组折叠兜底）；`list_conflicts` 只看第一页 200 条；深度 > 1 的邻域只能一步步走过去；对象本身不显示历史属性版本（`reconstruct` 仍在审计页）。

## 排障

| 现象 | 先查 | 说明 |
|---|---|---|
| `admin` 登录名或密码不正确、找不到初始密码 | 平台是否已经有活跃管理员（此时密码文件已被删除、不会重生成） | 按 `host-bootstrap.md`「首次登录」读 `secrets/setup/initial-admin-password`；文件丢了用 CLI `create-platform-admin`/`set-password` 兜底 |
| 登录页提示登录名或密码不正确 | 用户是否存在、密码是否已由管理员设置（迁移回填的用户无密码，需 `bootstrap.js set-password` 或"用户"页重置） | `POST /api/auth/login` 一律返回 401 `bad_credentials`。连续错 5 次锁 5 分钟，期间密码对了也是这个回答；到期后再连错 2 次又锁 5 分钟，登录成功后从头计数。是不是被锁，看平台审计里的「账户已锁定」（`user.login_locked`，写着锁的是谁、到几点、是登录还是改密码时锁的），锁着期间的尝试在内核日志里（`event: login_refused`，只有用户 id）。等到点，或由平台管理员重置密码。被锁的就是唯一的平台管理员、进不了平台审计时，在主机上看 `docker compose logs kernel` 里有没有 `login_refused`，或等到点再试。已登录后改密码被锁仍返回 423 `locked` |
| 登录后页面要求先改密码 | 该用户的密码是临时密码（管理员设置 / `set-password --temporary`） | 内核在改完之前对所有工作区能力返回 403 `password_change_required` |
| 登录后看到"你还不属于任何工作区" | 该用户没有活跃的成员资格（平台管理员默认没有业务数据权限，§7.11） | 由工作区 owner 在成员页添加，或管理员在"用户"页加成员资格 |
| 登录页（API key 折叠项）提示"This key was not accepted" | key 是否来自本工作区的 `bootstrap add-principal` 或治理页新建的成员 | WS `authenticate` 返回 `-32001 unauthorized` |
| 页面红色横幅显示 `network` | caddy → kernel 的 `/api` 反代、kernel 是否在跑 | `fetch` 本身失败（不是内核错误码） |
| 横幅显示 `Illegal invocation` | 已在本 PR 修复（`lib/http-client.ts`） | 旧构建的 bug：全局 `fetch` 被当方法调用；重新 `docker compose build caddy` |
| Approvals 显示"需要 operator 角色" | 该 principal 的 `role` | `list_pending` 的 `minRole: 'operator'` |
| 治理页显示"该能力尚未上线 Not live yet" | S3.11 内核 PR 是否已合并部署 | `isNotFoundError`——不是配置错误，是两条并行 PR 尚未都上线 |
| 治理页显示"需要 owner/operator 权限" | 该 principal 的角色；侧栏角色徽标 | 对应 capability 的 `minRole` |
| 成员页创建/轮换后密钥找不到了 | 密钥只显示一次，关闭抽屉前是否已复制 | 设计如此（S3.11："API key 只显示一次"）；忘记复制需再次 `rotate_api_key`（服务凭证） |
| 人类成员的抽屉里没有"轮换 API key" | 设计如此（2026-10-02 D-25） | 人用密码登录；自动化用服务凭证或「设置 · 连接」签发的 MCP Handle。CLI 发的遗留 key 在重置密码、改密、停用或移出工作区时清除 |
| 页面顶部出现「连接已断开，正在重连 · 数据可能过时」 | kernel 是否重启、caddy `/ws` 反代 | `WsClient` 按指数退避加抖动自动重连（1 s 起、翻倍、30 s 封顶，重连认证成功后归零），并从最后 sequence 续订。会话本身失效时不重连：`-32001`（登出、管理员重置密码、停用用户或成员、会话过期）或 HTTP `unauthorized` 直接回登录页；`-32002`（本工作区成员资格没了）重读 `/api/auth/me`，换到其余工作区或"你还不属于任何工作区"页 |
| 系统接入提交后 `manifest_fetch_failed` / `gatekeeper_timeout` / `gatekeeper_error` | 横幅里门的原文 | 502/504：门或 manifest URL 未响应；修 endpoint/manifestSource 后重试 |
| 系统接入提交后字段变红（400） | 字段下的说明 | `invalid_params`：例如选了 connected_account 却没填凭证 |
| "Registered systems" 只显示 50 个 | 无解，内核 `search` 无分页 | 见"已知缺口"；"Health & operations" 详情抽屉（`get_gatekeeper`）不受此限制，但需要该 capability 已部署 |
| 接入向导第④步"提议重分类"提交后显示 `conflict`（409） | 该 Operation 是否已经 `publish_manifest`/`publish_operation` 发布 | 见"已知缺口"第 11 条——已发布的身份现在会开一条新修订草稿，不再 409；仍是 `origin:'import'` 且尚未发布的草稿再次 propose 依旧 409（I16，内核规则，不是 UI bug） |
| 我的智能体页保存后提示需要 owner 权限 | AgentPolicy 的 `memberCanEditProfile` | member 编辑自己的 AgentProfile 需要该策略开启；owner 可在"模型与配额"页调整 |
| 我的智能体页 autoApproveLow 勾选框被禁用 | AgentPolicy 的 `allowMemberAutoApproveLow` | 该策略关闭时，无论谁在编辑，这个字段都禁用并显示说明 |
| 浏览器反复弹证书警告（点过"继续访问"之后又出现） | 一次性把 Caddy 内部根证书导入客户端信任库：主机 `${NEXTTIME_DATA}/caddy/caddy/pki/authorities/local/root.crt` → Windows「受信任的根证书颁发机构」/ macOS 钥匙串 / Linux `update-ca-certificates` | Caddy 内部 CA 签的叶子证书会轮换（`deploy/caddy/Caddyfile` 已把默认 12h 调到 90 天，并把中间证书寿命从 7 天调到 100 天——不调中间证书时叶子寿命会被钳到 7 天；改 Caddyfile 后要 `docker compose restart caddy`），Chrome 的例外只绑定单张证书指纹，轮换即失效；导入根证书后不再出现 |

## 已知缺口（内核侧，控制台已就地绕过）

1. ~~没有"当前 principal 是谁 / 什么角色"的直接读取能力~~——S3.11 协调追加的 `get_workspace.caller` 填了这个缺口，`hooks/useWorkspaceIdentity.ts` 把它当权威来源；403/200 双向推断（见"角色与可见性"）现在只是该字段尚未 ready/未部署时的 fallback，不再是唯一来源。
2. ~~没有 principal 目录~~——S3.11 的 `list_principals` 填了这个缺口；`connect_gatekeeper`/`GrantCapabilityForm` 的成员下拉在该 capability 部署前仍退化为手填 id。
3. ~~没有列出已决定 ActionRequest 的能力（`list_pending` 只回 pending，`get_action` 按 id）——"All" 标签只包含本会话观察到的决定~~——S5.5（遗留 21）的 `list_action_requests` 填了这个缺口：全部状态、与 `get_action` 同一可见性（owner 全部；其他人为 I14 匹配授权或自己发起的，R-42）、keyset 分页；审批页"历史"tab 已接（`ApprovalQueuePage.tsx`）。按 Task / WorkerRun 过滤已随 S6-A 补上（见第 6 条）。
4. ~~`search` 固定 50 条上限、无分页、无排序参数~~——内核侧已由 W5（STATUS 遗留 2）补上 `limit` / `cursor` keyset 分页与 `truncated` 标记；**控制台侧**（S6-A B5）：凡能力支持 `limit` / `cursor` 的列表（审批历史、关联审批、审计流、图谱搜索）都已改 keyset 加载更多；`list_grants` / `list_principals` / `list_skills` / `list_procedures` / `list_worker_definitions` / `list_tasks` 在注册表里没有分页参数，对应页面保持单页（不造参数）——内核侧扩展候选。
5. ~~`approve` 没有 `reason` 参数（`reject` 有）——理由只随 Reject 提交~~——S6-A（C25）内核侧已补：`approve{actionRequestId, reason?}` 与 `reject` 对称；`blastRadius = high` 时 `reason` 必填（非空白），缺省 400 `reason_required`，在 `governance/approval/decide.ts` 强制，不只是前端校验；理由写入 Approval Decision 的 `rationale.reason` 与 `action_request.approve` 审计行；`approve` / `reject` / `get_action` / `list_pending` / `list_action_requests` 的行上新增 `decisionReason` / `decidedBy` / `decidedAt`（无人工决定时为 `null`）。控制台侧（S6-A）：审批页与对话内卡片都用 `ui/ApprovalCard`，高影响 Approve 与所有 Reject 走 `ConfirmTier high`，History 显示决定字段。
6. ~~没有 Task → ActionRequest 的读取——"Linked approvals" 只能从 `list_pending` 按 `parentWorkerRunId` 反查 pending 的~~——S6-A（C28）内核侧已补：`list_action_requests{taskId?, parentWorkerRunId?}`，`taskId` 在 handler 里解析为该 Task 的全部 WorkerRun（`application/task`），已决定的行一样返回；未知 `taskId` 返回空页而不是 404（与未知 `gatekeeperId` 一致）；I14 可见性与 keyset 分页不变。任务详情页已改用它（S6-A `approvals/LinkedApprovals`）。
7. `action.pending` 推送的 `title`/`description` 仍由 `actionKind` 拼出（S2.11 已知偏离），`simulated` 恒为空。
8. ~~`cancel_connection_request` 未交付（S2.13 已知偏离），控制台没有取消按钮~~——S6-A（C26）内核侧已补：`cancel_connection_request{connectionRequestId}`（member：本人的申请；owner：任何申请，否则 403），仅 `requested → cancelled`（其它状态 409 `illegal_transition`，与 `create_connection` 对非 `requested` 行的回答一致），审计 `connection.request_cancelled`；行上以 `status: 'cancelled'` 表示（0005 迁移没有 `cancelled_at` 列，谁 / 何时取消看审计行）。注意 `list_connection_requests` 仍是 owner-only，member 取消后没有列出自己申请的读取能力（沿用 S2.13 的形状，未扩）。取消按钮已接（S6-C，`ConfirmTier medium`）。
9. ~~`list_quotas`/`list_policies` 没有公开的行结构（`Policy`/`Quota` 在写侧都是 `set_policy{policy: jsonRecord}`/`set_quota{key,value}` 的不透明结构）——模型与配额页把 Quota 渲染成 key/value 表，Policy 渲染成脱敏后的 JSON 折叠块，不假设列名。~~——S6-B（C29）核对：行结构其实早已公开——`packages/shared/src/wire/governance.ts` 的 `QuotaListEntryWireSchema`（`{key, value, isDefault, updatedBy, updatedAt}`，`application/task/quotas.ts` `listQuotas`）与 `PolicyWireSchema`（`{id, actionKindTag, blastRadius, autoApprove, requesterCanApprove, setBy, createdAt, updatedAt}`，`resource-wire.ts` `toWirePolicy`），都是 `.strict()` 且被 `KERNEL_VALIDATE_RESULTS=1` 校验；内核无改动，`ModelsPage.tsx` 改为按这两个形状渲染真实列（配额：键 / 生效值（`null` = 不限）/ 默认或覆盖 / 设置人 / 时间；策略：动作种类 / 影响 / 自动批准 / 申请人可自批 / 设置人 / 时间）。
10. `export_prov` 未在审计页接入（范围外，留给后续任务）——S6-A（C27）内核侧补了 `nodeId` 参数（与 `explain{nodeId}` 同一种无类型 id，内核按 Fact → Activity → Decision 解析），审计页"导出"可直接把当前 explain 的 id 交给它；`audit_query` 的筛选结果（一组审计行）不是溯源图，`export_prov` 不覆盖它——那一半若要导出，前端把已拿到的 `audit_query` 页序列化即可。审计页已接：展开的记录和溯源抽屉导出 PROV（`audit/AuditRowDetail.tsx`、`audit/AuditDrawers.tsx`），「导出当前结果」导出已加载的记录（`audit/AuditExportDialog.tsx`）。
11. ~~（S3.12）接入向导第④步"提议重分类"对刚导入的 Operation 结构性地总是 409~~——**内核侧已修复（fix/operation-revision-via-propose）**：`propose_operation` 的冲突守卫（`governance/gatekeepers/manifest.ts` 的 `isOwnProposalDraft`）过去只允许替换**同一提议者**此前通过 `propose_operation` 自己写的草稿，向导审核页每一行都是 `origin:'import'` 的 Operation（`publish_manifest` 早已把它发布成 `published`），从不满足这个条件，一律撞上 `OperationIdentityConflictError`（HTTP 409 `conflict`）。现在 `propose_operation` 对一个**已发布**的身份会开一条新的修订草稿（`version = 已发布版本 + 1`，`draftOf` 指回已发布行；已发布行本身完全不动，`find_operations`/`list_allowed_operations`/门工具解析/`getPublishedOperation` 在修订发布前继续返回它），owner 再用既有的 `publish_operation` 二次调用发布这条修订草稿——**同一事务**内把旧版本转为 `deprecated`（除非它已经被单独弃用，那时跳过、不报错），发布 Activity 的 `metadata.supersedes` 记下被替换行的 id 供 audit/explain 查询；`list_operations`/`get_gatekeeper.operations` 继续展示完整版本历史（旧版本仍可见，只是 `status` 变成 `deprecated`）。若目标此刻仍是 `origin:'import'` 且尚未 `publish_manifest` 的草稿，`propose_operation` 仍然 409（该草稿不是提议者通过 `propose_operation` 自己写的，与 I16 一致，未变）。控制台一侧未改：按钮仍然调用真实的两个 capability，把内核的原话通过 `ErrorBanner` 显示出来，行为自动跟随内核修复而改善。详见 `governance/gatekeepers/manifest.ts` 模块级注释与 `manifest.test.ts`。
12. ~~（S3.12）目录页与接入向导都没有 Operation 调用/审批统计列~~——**已实现（feat/operation-stats-and-worker-definition-filter）**：`get_operation_stats{gatekeeperId?, days?}`（`connection` 组，`mode: observe`，`minRole: member`）注册在 `packages/shared/src/capabilities.ts`，`handler` 与 `list_operations` 同一模块（`gatekeeper-read-handlers.ts`）。返回 `{items: [{gatekeeperId, operationName, calls, approved, rejected, autoApproved, failed, lastCalledAt}]}`——**execute 类 Operation 专属**：四个分类计数来自 `action_requests` 的 `status` 列，按**当前**状态取（`governance/approval/reads.ts` 的 `getOperationStats`），不是"曾经历过"的累计决策历史；`calls` 是窗口内不限状态的总数。**observe 类 Operation（`<gate>.<op>`/`observe_operation`）未纳入**——`substrate/audit` 的 `queryAudit` 服务接口既无日期范围过滤也无 payload 路径分组，直接查 `audit_records` 表又违反该模块自己的边界（"其它模块不得直接查询其表"），扩展这个查询面超出本次范围；留作已记录的缺口而非编造近似值。`CatalogPage.tsx` 的 Operations tab 已去掉 TODO，加了调用/批准/拒绝/最近四列（独立于 `list_operations` 的 `useCapabilityList` 调用，取不到该 capability 或某一行没有匹配的 stats 时单独显示"—"，不拖垮整个列表）。
13. **（S3.13）`get_agent_profile`/`set_agent_profile`/`get_agent_policy`/`set_agent_policy` 均由并行内核 PR 落地**——见上文"内核并行落地"一节；控制台已按契约把 UI 编完，等待该 PR 合并部署。

## CI（Playwright）

`.github/workflows/e2e.yml`（新增工作流，与 `ci.yml` 完全分离，`ci.yml` 本身未改动）在每个 PR 和
推送到 `main` 时把 `packages/web/e2e/` 下全部 spec 跑一遍（P-A2 起含 `workspaces.spec.ts`：管理员建部门工作区 → 委托 owner → owner 只见自己工作区的配置页、模型下拉收窄；`playwright.config.ts` 用两个 project 让 `login.spec.ts` 最后跑，因为它的锁定用例会锁住 `admin`）。整套分两半同时跑（遗留 694）：作业 `web-e2e-part (1)` 跑 `00-gates/` 与
`e2e/` 下文件名以 a–g 开头的 spec，`web-e2e-part (2)` 跑其余的（含最后的 `login.spec.ts` 与 `resilience/`），哪个文件在
哪一半由 `playwright.config.ts` 按 `E2E_PART` 决定，本地不设就是全部；必需检查 `web-e2e` 只在两半都成功、
两半合起来走到的写入口与 capability matrix 相符时通过。每一半各起自己的一套栈，步骤相同：

1. checkout（pinned SHA，与 `ci.yml` 同一约定）、`pnpm/setup`（Node 22）、`pnpm install
   --frozen-lockfile`，`pnpm --filter @nexttime/web exec playwright install --with-deps
   chromium`。
2. 在 runner 自己的临时目录生成一份 `NEXTTIME_DATA`（`deploy/ci/env.ci.template` 套上这个路径写出
   `.env`），依次 `sudo` 跑 `scripts/host-bootstrap.sh` → `scripts/host-env-init.sh` →
   `scripts/gen-handle-keys.sh`（与真实主机部署同一套脚本，未做任何 CI 专用改写——只是加了
   `sudo`，因为这些脚本按设计把 `secrets/*.env`/`secrets/*.key` 写成 `0600`/`0640` 且 root 拥有，
   之后每一条 `docker compose` 调用因此也带 `sudo`），再把 `config/llm-providers.fake.example.yaml`
   复制成 `${NEXTTIME_DATA}/config/llm-providers.yaml` 并给 `secrets/llm-proxy.env` 追加
   `FAKE_LLM_API_KEY=fake`（CI 走 llm-proxy 的 env 兼容回退；主机上按 `docs/runbooks/host-agent-host.md` §3 写成 key 文件，R-24）。`.env` 里
   `AGENT_RUNTIME=fake`——见下方"为什么只需要三个常驻容器"。
3. `docker compose -f docker-compose.yml -f deploy/ci/docker-compose.ci.yml build kernel caddy
   llm-proxy`，然后一次性 `docker compose run --rm --no-deps llm-proxy node dist/cli/gen-models.js`
   （与 Makefile `gen-models` target 同一条命令，只是直接内联在工作流里而不经 `make`，见
   `deploy/ci/env.ci.template` 头部注释），把 `llm-providers.yaml` 里的 `fake`/`fake-echo` 投影成
   `models.json`，供治理页的模型列表用。
4. `docker compose ... up -d --wait postgres`，然后**先于 `kernel` 服务**跑
   `docker compose run --rm --no-deps kernel node dist/cli/migrate.js`。顺序是硬约束，不只是习惯：
   `kernel` 自己的启动流程有一个不带 try/catch 的 `await interruptStaleRunningTurns(...)`
   （`packages/kernel/src/index.ts` `BackgroundServices.start()` 第一行；`main()` 外层只把这个
   reject 打个日志，不重新抛出也不重试）——如果这时 `activities` 表还不存在，这一步直接抛错，
   紧跟其后的 `dispatcher.start()` 永远不会执行，`send_chat_message` 仍然返回成功（消息与 Turn
   行都建好了），但没有任何东西驱动这个 Turn 往下走，页面上的 Turn 会永远停在 `running`。第一次真
   实跑通这个工作流时踩到的坑——最初的版本是 `up -d --wait postgres kernel caddy` 在前、migrate
   在后，`chat.spec.ts` 因此稳定失败在"等 Turn completed"这一步。
5. `docker compose ... up -d --wait kernel caddy`（此时数据库已迁移完毕，`kernel` 的启动恢复扫描
   能正常跑完），再对 `https://127.0.0.1:8443/api/health` 轮询 `curl -sk`（caddy 是自签证书，
   Playwright 侧对应 `playwright.config.ts` 的 `use.ignoreHTTPSErrors: true`）直到 200——caddy 本身
   在 `docker-compose.yml` 里没有声明 `healthcheck:`，`--wait` 只能确认它在跑，这一步才是真正的就
   绪门槛。
6. `docker compose run --rm --no-deps kernel node dist/cli/bootstrap.js create-workspace --name
   ci-e2e --owner owner`（与 `scripts/accept_s1.sh` `bootstrap_step` 同一套输出解析）拿到一个
   owner API key、owner principal id 与 owner 的控制台登录名（`::add-mask::` 遮蔽 key，日志里不出现）。
   在这之前（P-A1 新增）"Read the initial admin password" 已经用 `sudo cat` 读走
   `secrets/setup/initial-admin-password`（kernel 启动时预置 `admin` 用户并写下它）导出
   `WEB_E2E_ADMIN_LOGIN=admin` 与 `WEB_E2E_ADMIN_INITIAL_PASSWORD`。接着两步（W7 新增）：
   "Add a second principal (operator) for approvals.spec.ts" 跑 `bootstrap.js add-principal
   --workspace <id> --name bob --role operator`，导出 `WEB_E2E_API_KEY_B`（遮蔽）与
   `WEB_E2E_PRINCIPAL_ID_B`；"Seed two pending ActionRequests (approvals.spec.ts)" 把 README 的
   `psql` 种子块通过 `docker compose exec -T postgres psql … <<'SQL'`（SQL 走 stdin）跑两遍：审批行的
   `resource_scope` 用 `e2e-approve-flow` 标记；隔离行像真实 `request_action` 一样以自己的门 id 作
   `resource_scope`（R-26 / D-14：`grant_capability` 只能按门授权，I14 拿门授权去匹配 `resource_scope`），
   并导出 `WEB_E2E_ISOLATION_GATEKEEPER_ID`；最后导出 `WEB_E2E_SEED_ACTION_REQUESTS=1`。再一步（S4.1 新增）"Set console passwords" 用 `bootstrap.js set-password`
   （密码走 stdin）给 owner 设永久密码、给 bob 设临时密码，导出 `WEB_E2E_OWNER_LOGIN/PASSWORD` 与
   `WEB_E2E_TEMP_LOGIN/PASSWORD`（密码遮蔽）。
7. `WEB_E2E_BASE_URL=https://127.0.0.1:8443 WEB_E2E_API_KEY=<刚拿到的 key> ... corepack pnpm
   --filter @nexttime/web e2e`——跑全部 spec（`chat.spec.ts`、`governance.spec.ts`、
   `approvals.spec.ts`——后者靠上一步新建的第二 principal 与种子行不再 skip；`explorer.spec.ts`
   用 owner 的密码登录；`login.spec.ts` 用 `admin` 的初始密码首登 → 强制改密 → 落在概览页 → 打开用户页 →
   登出；随后 owner 密码登录、临时密码强制改密、连续 5 次密码错误把 `admin` 锁定）。
   `playwright.config.ts` 强制 `workers: 1`——这几个 spec 共用同一个 kernel/Postgres，部分场景假设
   对服务端状态的独占访问（如"最近创建的那个 Chat"），跨文件并发跑没有意义，序列化换来的确定性比
   省下来的几秒钟值。
8. `packages/web/playwright-report/` 与 `packages/web/test-results/`（trace，
   `retain-on-failure`）无论成败（`if: always()`）都当 artifact 上传（`playwright-report-1`、`playwright-report-2`，每半一份）——`playwright.config.ts` 的
   `retries: process.env.CI ? 1 : 0` 让重试后才通过的用例仍在报告里显示为 flaky，而不是被一次性
   的失败上传掩盖；`docker compose ... down -v` 同样无论成败都执行。

**为什么只需要三个常驻容器（postgres/kernel/caddy）**：登录/对话/审批队列/治理四类页面全部经
`AGENT_RUNTIME=fake`（`packages/kernel/src/application/host-bridge/fake-runtime.ts`）在内核进程
内直接回显，从不经 agent-host/worker-supervisor/llm-proxy/egress-proxy/docker-socket-proxy 出站——
这正是 `.env.example` 里 `AGENT_RUNTIME=fake` 那条注释说的"跳过整条容器/pi 链路"，也是本工作流刻意
不起这些服务的原因（顺带绕开了 agent-host/worker-supervisor 需要的 docker-in-docker）。`llm-proxy`
只在第 3 步被一次性 `run`（生成 `models.json`），从不 `up`；`fake-llm` 干脆不建——`gen-models.js`
只本地解析 `llm-providers.yaml`，从不请求 `fake-llm`，而聊天走的是内核自己的 FakeAgentRuntime，同样
不请求它。

**耗时**：三个多阶段镜像各自 `pnpm install --frozen-lockfile` + 构建，runner 本地无跨次持久层缓存
（每次全新 VM）——预计几分钟量级；未接入 GitHub 的 Docker layer cache action（`docker compose
build` 走 compose 自身路径，没有直接的 `--cache-from/--cache-to type=gha`，需要额外的 buildx bake
接线，留作后续如果这几分钟成为瓶颈时再做）。

**目前不是必需检查**：`e2e.yml` 与 `ci.yml` 是两个独立工作流，仓库分支保护规则目前只列
`ci.yml` 的三个 job（`quality`/`test`/`guards`）为必需——`e2e / web-e2e` 想升级为必需检查，需要仓库
管理员在 GitHub 仓库设置的 branch protection 里手动把它加进必需状态检查列表（这个仓库里没有别的
地方能声明"必需"，它是 GitHub 项目设置，不是任何 workflow 文件的属性）。W7 跑通全部三个 spec 之
后，这个工作流已经具备升级为必需检查的条件；一旦升级，`e2e` / `web-e2e` 这两个名字必须保持字节
不变，且不能给这个工作流加 `paths`/`paths-ignore` 过滤器——一个必需检查如果对某次 push 不产生任何
运行记录，GitHub 会把它当成"仍在等待"而不是"跳过"，纯文档 PR 会因此永远卡在合并前，无法合并。

**已知的不稳定来源**：docker 镜像构建时间随 runner 负载波动；`docker compose up --wait` 与
`/api/health` 轮询给了启动一定余量，但一个明显偏慢的 runner 仍可能需要放宽 job 的
`timeout-minutes`；`gen-models`/`bootstrap`/`migrate` 都是一次性 `docker compose run`，不依赖任何
定时任务或后台重试，失败即报错退出，不会静默重试掩盖问题。

**本地复现**：`deploy/ci/env.ci.template` 头部注释有完整命令；本质上就是上面 1-6 步去掉 checkout/
pnpm setup（本地已有）。

## UX 门槛与旅程测试（S8 W1-B）

`e2e/00-gates/`（三档截图回归、axe、文案守卫）与 `e2e/journeys/`（六条旅程骨架）是
`docs/development-tasks.md` §5e 决定 F4/F5 的落地——不是另一个独立工作流，跟其余 spec 一样归
`web-e2e` job 管，跟着一起跑、一起在 CI 的 Linux runner 上产出证据。

**每页一个主按钮**（第 5 批，视觉规格 V7）：`content.spec.ts` 在 axe、文案守卫之后数一遍页面上可见的
主按钮，旧的 `ui/Button`（`.btn-primary`）和 `kit/button`（`.bg-primary`）都算（对话框、抽屉里的
不算，它们是自己的范围），超过一个就失败。没有基线可写：写基线模式下
它照样断言，刷新基线盖不住第二个主按钮。列表每行、每张卡上的动作用次要按钮；空状态里重复页头的
动作也用次要按钮。

**为什么 `00-gates/` 目录名前缀 `00-`**：Playwright 按文件路径字母序发现 spec（`playwright.config.ts`
自己的注释里已经在依赖这一点——`login.spec.ts` 的锁定用例必须排最后）。`00-` 让这一批测试排在最前，
在任何别的 spec 往共享的 `ci-e2e` 工作区里写数据之前跑——这是"每个页面截图时内容尽量确定"的主要手段
（`e2e/lib/determinism.ts`、`e2e/00-gates/surfaces.ts` 各自的文档注释里有完整推理，包括"为什么截图
状态测试用完一个新建的对话要立刻归档"——不归档会顶掉 `approvals.spec.ts` 和
`journeys/03-approve-action.spec.ts` 依赖的、"最近一个对话"这条线索）。

**`journeys/` 故意不跟着用数字前缀排位**：早期版本试过给它也加前缀、排到 `chat.spec.ts` 前面——
`chat.spec.ts` 自己的第一个用例会新建一个从不归档的对话，排在它之后会让③审批一个执行类动作的
"哪个对话有我的卡片"猜错。但排到 `chat.spec.ts` 前面同时也排到了 `approvals.spec.ts` 前面，带来另一个
真实 CI 失败：③自己的批准会往同一个对话里写"已批准"状态行，顶到 `approvals.spec.ts` 自己那条不限定
文本、只按 `data-status="approved"` 找状态行的断言（两次真实的基线生成 CI 失败，不是纸上谈兵）。
第三版改成"挨个打开对话列表找真正带着目标卡片的那一个"（不假设"最近一个对话"就是它），排位问题
是解决了，但拉 CI 失败时留下的数据库快照一比对，看清了更深的问题：同一个 `actionRequestId` 的
`system.action_update`（批准/失败）消息会落进不止一个对话——`application/linkage/chat-targets.ts`
的 `resolveDefaultChat`（"最近一个对话"）在两次事件处理之间解析到了不同的对话，是内核侧 linkage
的行为，`packages/kernel/**` 不在这条车道允许改的文件范围内，继续在对话层面找"正确的那张卡片"
没有稳定解。最终版本③不再看对话卡片：批准后切到 `ApprovalQueuePage` 同一页的"历史 History" tab
（`list_action_requests`），挨个打开历史行的详情抽屉比对 `resourceScope`（历史行列表本身不渲染
这个字段，只有详情抽屉渲染），再读 `approval-status` 的 `data-status`——同一页内的权威状态，天然
不经过"卡片落在哪个对话"这一层，因此也不需要跟任何其他 spec 的文件名排位协调。
`journeys/helpers.ts` 里不再有专门找对话的辅助函数（`findChatWithActionCard` 已删除）。

### UX 门槛基线

**三档截图基线只能在 CI 的 Linux 上生成，本机（含这台 Windows 开发机）生成的基线不能用**——字体栅格化
在不同操作系统上不是像素级一致的，本机截图在真实 CI 跑时会稳定失败。生成/更新基线的流程：

```bash
# 1. 在要出基线的分支上手动触发一次 workflow_dispatch，update_baselines=true：
gh workflow run e2e.yml --ref <branch> -f update_baselines=true
#    只触发一次：e2e.yml 的 concurrency 按分支取消进行中的运行，再触发会取消刚建的那次。新运行
#    要过几十秒才出现在按分支筛选的列表里，不带 branch 查 `actions/workflows/e2e.yml/runs` 更快。

# 2. 等它跑完（这一步等价于正常跑一遍 web-e2e，只是 Run web e2e 换成 --update-snapshots=changed
#    且 axe/copy-guard 换成"写基线"模式——其余 15+ 个 spec 的断言不受影响，仍然是一次完整验证）。
#    =changed 只重写比对失败的截图，其余 PNG 与检出的一模一样，所以第 3 步整目录覆盖后，
#    git diff 里只有真正变了的那几张（遗留 154；以前用 =all，每次都把噪声一起重写）。
#    容差是 0 个像素（遗留 1137），所以一个改动在哪几档看得见，就重写哪几档；没重写的那档和
#    旧基线没有一个看得出不同的像素，不用手工删图：
gh run watch <run-id>

# 3. 下载 gate-baselines 产物（screenshot PNG + 两个 *-baseline.json），解压覆盖到本地：
gh run download <run-id> -n gate-baselines -D /tmp/gate-baselines
cp -r /tmp/gate-baselines/00-gates/__screenshots__ packages/web/e2e/00-gates/__screenshots__
cp /tmp/gate-baselines/00-gates/axe-baseline.json packages/web/e2e/00-gates/axe-baseline.json
cp /tmp/gate-baselines/00-gates/copy-guard-baseline.json packages/web/e2e/00-gates/copy-guard-baseline.json

# 4. 提交，推送，让同一个 PR 再跑一次*普通*的 web-e2e（不带 update_baselines）——应该绿；
#    再手动重跑一次确认不是巧合（截图/axe/文案守卫的确定性证据）。PR 正文列出重出了哪几页、
#    每页变了什么，审的人照着看图：
gh pr checks <pr-number> --watch
```

**基线只收紧不放宽**（`e2e/00-gates/ratchet.ts` 的设计）：axe 与文案守卫的基线是"今天已知的问题"
清单，每条对应一个会修掉它的审计条目（S5 对比度、S6 命中区、S8 字号……）；新问题会让 CI 红，旧问题
消失/减少不会——基线本身要等对应的修复 PR 合入后，再跑一次 §"生成/更新基线"把它收窄，不能顺手在
无关 PR 里放宽。截图基线同理：容差是 `maxDiffPixels: 0`（`playwright.config.ts`，遗留 1137）。这个数是量出来的：
8 台 runner 各拍一遍全部 156 张，同一张图的任意两次之间，只有成员的随机 id 没遮住的地方不同（已遮），其余没有一个像素不同；
而页面上一个数字变了只差 2 到 11 个像素，留一点余量就看不见它。只在有真实证据（同一个提交的两次运行
仍然不同，并且说得出是什么在变）时才放宽，写成像素数，不写成比例；不能因为一次 CI 红就调松了事。

**截图门红了，而你没想改这一页**，先看那次运行的 `playwright-report-1` 产物里的 diff 图（`00-gates/` 在第 1 半）：

- 差在一个 id、时间、日期这类每次运行（或每个月）都不同的值上：给那个元素加 `data-volatile`（时间用
  `<time>`），不要放宽容差；
- 差在内容或样式上：是这个 PR 或刚合进来的 main 带来的，确认是想要的再按上面 1-4 步重出基线；
- 很多页面同时差、而代码没动：多半是 Playwright 的 Chromium 或 runner 镜像换了字体栅格化。`web-e2e` 的 runner 版本写死在
  `e2e.yml`，换它（或升 Playwright）单独开一个 PR，全部重出；
- 只有 `state-chat-with-reply` 在重试里差几十个像素：看第一次是为什么失败的（例如等回复超时）。第一次留下的对话
  让左栏的「进行中 / 已归档」计数变了，重试一定会红，要整个作业重跑，不是基线的问题。

**六条旅程**（`e2e/journeys/README.md` 有完整的"一条旅程怎么写"约定）：今天只有 ③ 审批一个执行类
动作、⑥ 添加成员并让其可用 是真实通过的——这两条依赖的能力（`approve`、`add_member`）本来就是
S2.10/P-A1 起的稳定能力，不是这一波新做的；其余四条（①②④⑤）产品今天还做不到（W2/W3 才补），用
`test.fixme` 占位，body 里写了真实的操作序列，等对应功能上线后去掉 `fixme` 就是验收标准。

**后续改界面的 PR（W1-A1 PageHeader 迁移、W1-A2 Markdown/时间格式化等）怎么重新出基线**：这些 PR 改
的正是三档截图会拍到的页面本身，在它们自己的分支上第一次跑*普通* `web-e2e`（不带 `update_baselines`）
预期会红——旧基线拍的是迁移前的样子，这个红是"确实改了界面"的证据，不是故障。把失败任务里
`playwright-report-1` 产物（`trace: retain-on-failure`，含每张截图的 expected/actual/diff 三联图）当作
截图证据交给维护者看，跟 §5.9"截图认可是维护者关口"的约定一致——维护者认可这次视觉改动之后，在
**这个 PR 自己的分支**（不是 main，也不是另开一个分支）上按上面 1-4 步重新出基线：
`gh workflow run e2e.yml --ref <这个 PR 的分支> -f update_baselines=true`，下载、提交、推送，让同一个
PR 的 `web-e2e` 转绿两次。`--ref` 必须是这个 PR 自己的分支——基线要和改动一起进这个 PR 的历史，不是
先在别处生成好了再复制过来（那样提交记录对不上，将来 `git blame` 一张基线图会指向错误的 PR）。axe/
文案守卫基线同一次一起重新生成，且只应该变小或不变：如果这个 PR 顺带修了对应的审计条目（比如 W1-A1
可能顺带碰到 S1/S12，W1-A2 碰到 C2/PW1），新基线里那几条 violation/命中会自然消失；如果重新生成后
新基线反而比旧的**更大**（多出不在这个 PR 计划内的 violation 或文案命中），先别提交——那通常意味着
这次界面改动带来了新的无障碍或文案问题，需要维护者在 PR 里确认"这是不是预期内的"，而不是当成基线
正常收紧一并接受。

## 验证

```bash
corepack pnpm --filter @nexttime/web lint
corepack pnpm --filter @nexttime/web typecheck
corepack pnpm --filter @nexttime/web test
corepack pnpm --filter @nexttime/web build
# 有内核与浏览器时（README "End-to-end (Playwright)"）：
WEB_E2E_BASE_URL=... WEB_E2E_API_KEY=... corepack pnpm --filter @nexttime/web e2e
```
