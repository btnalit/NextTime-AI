# 控制台现状：页面清单与 web-e2e 覆盖

> 本目录的第 1、2 节，说明见 [README.md](README.md)。这是**现状**，随代码更新：每批控制台改动合入后，前端侧把这里改成合入后的样子。
>
> 当前对应 `main` 提交 `3a0d431`（2026-11-29 UTC），`packages/web`。数字与表格都从代码读出，与代码冲突时以代码为准并修正本文。

## 1. 现有页面与路由清单

控制台是 React + Vite 单页应用，哈希路由、无路由库。三个文件定义了全部入口：`src/lib/router.ts`（路由与链接）、`src/lib/nav.ts`（导航分组与所属外壳，也是面包屑的来源）、`src/routes.tsx`（路由到页面）。谁能打开哪页由 `src/lib/route-access.ts` 的 `ROUTE_REQUIRES` 决定，侧栏、站内链接和直接输入地址都读这张表。

**角色口径**。工作区角色 5 个：所有者 owner、构建者 builder、运维 operator、成员 member、审计员 auditor。平台角色 2 个：管理员 admin、普通用户。下表的「审批人」指运维和所有者（`list_pending`、`approve` 的最低角色是 operator）。「全员」指工作区内任何角色。

**侧栏可见性规则**（`components/shell/Sidebar.tsx`，控制台重构第 1 批起）：工作区控制台分「工作、审批、能力、管理」四组（原「我的」两页第 2 批并入「设置」）；「能力」「管理」两组对确认是成员角色的人、以及没有工作区的会话整组隐藏（原「治理」组的规则）；组内单项再按 `ROUTE_REQUIRES` 过滤，一组里一项都不剩时整组不出现（D9）。平台页面只对平台管理员可见，在单独的「平台管理」外壳里（D1），概览之后分「租户、接入与模型、管理员智能体、运行与维护、设置与审计」五组；个人的页面在第三个外壳「设置」里（第 2 批），分账户、外观、我的智能体、连接、安全五组，顶部「返回…」回到进来前的页面；没有工作区的平台管理员只看到账户、外观、安全三组（`routes.tsx` 的 `SETTINGS_WITHOUT_WORKSPACE`）。外壳之间经页脚的用户菜单切换，界面语言与登出也在用户菜单里。窄于 960px 时侧栏换成顶栏加抽屉，内容相同（D8）；第 7b 批起抽屉按组折叠，新对话、搜索、铃铛在顶栏。

### 1.1 登录前与会话建立（不在导航里）

| 页面 | 地址 | 做什么 | 主要接口 |
| --- | --- | --- | --- |
| 登录 | `/`、`#/login` | 密码登录，或用 API key 登录 | `POST /api/auth/login`、`GET /api/auth/me` |
| 强制改密 | 无独立地址 | 临时密码首次登录后必须改密 | `POST /api/auth/password` |
| 还没有工作区 | 无独立地址 | 已登录但没有任何成员资格时的说明页：复制登录名交给加人的人，可去设置 · 账户或登出 | 无 |
| 平台连不上 | 无独立地址 | 启动时读不到内核的提示与重试 | `GET /api/auth/me` |

### 1.2 工作、审批、设置（原「使用」组 7 项：审批中心在「审批」，我的智能体与我的账户第 2 批移进「设置」外壳，其余在「工作」；今天是第 1 批新加的）

| 导航名 | 地址 | 做什么 | 谁用 | 主要接口 |
| --- | --- | --- | --- | --- |
| 今天 | `#/work/today`（默认落点；审计员落在审计页） | 问一句就开新对话；等你决定（和铃铛同一份，D10）；我的目标的状态条与最多 3 个没结束的目标；我的智能体（能用几个系统、哪些用不了、去哪里解决，完整的只在这一页）；最近的对话 | 全员；我的目标只给能确认目标的角色，等你决定只数这个角色能处理的，审计员没有我的智能体 | `get_workspace`、`execution_readiness`、`list_goals`、`list_gatekeepers` 与 `list_principals`（只在有动作等你决定时读，取名字）、`list_chats`、`new_chat`、`send_chat_message` |
| 对话 | `#/work/chats`、`#/work/chats/<id>` | 三栏：对话列表（按今天、昨天、更早分组）加会话。会话里有内联审批卡、目标卡、工具调用；附件和模型选择在输入区里；没有消息时给三个能点的开头；智能体一个系统都用不了、或还没有 Worker 时，输入框上面有一行，链到今天 | 全员 | WebSocket：`subscribe_chat`、`send_chat_message`、`new_chat`、`get_chat_history`；HTTP：`list_chats`、`rename_chat`、`archive_chat`、`stop_agent`、`execution_readiness`、`approve`、`reject` |
| 审批中心 | `#/work/approvals`、`#/work/approvals/<id>`；我发起的：`#/work/approvals/mine[/<id>]` | 动作审批队列，列表加详情；历史；「总是允许」。「我发起的」（C-017）：自己和自己的智能体提出的请求走到哪一步、在等谁，分进行中和已结束，只看不批 | 审批人；「我发起的」成员及以上，成员的审批中心只有这一块 | `list_pending`、`get_action`、`approve`、`reject`、`list_action_requests`、`set_auto_approved_action_kind`、`list_my_action_requests` |
| 目标 | `#/work/goals`、`#/work/goals/<id>` | 目标列表（我的 / 全工作区、按状态和请求人筛选，筛选写在地址里；进度、预算用量、来源）；单个目标的计划、步骤（输出里的长文本可以阅读、复制、下载）、验收、预算、修订；确认、暂停、恢复、取消、修订计划 | 全员（成员只看自己的，所有者看全工作区） | `list_goals`、`get_goal`、`get_goal_revision`、`list_goal_unresolved_actions`、`confirm_goal`、`reject_goal`、`pause_goal`、`resume_goal`、`cancel_goal`、`end_goal`、`release_goal_hold`、`revise_goal`、`decide_plan_revision`、`approve_step_trial`、`confirm_goal_acceptance`、`reconcile_goal_action` |
| 任务与定时 | `#/work/tasks`、`#/work/tasks/<id>` | 自己的任务，列表加详情：结果按输出约定显示，评审任务按准则列分数与理由并链到目标的验收；工具调用、关联审批、取消 | 全员 | `list_tasks`、`get_task`、`get_task_tool_calls`、`cancel_task`、`list_action_requests` |
| 任务与定时 · 定时任务（标签） | `#/work/triggers`、`#/work/triggers/new`、`#/work/triggers/<id>`、`#/work/triggers/<id>/edit` | 定时任务列表（按状态、创建人筛选）；单个定时任务的概览、运行记录、版本；立即运行、暂停（所有者暂停别人的即锁定）、恢复、解除锁定、删除；新建与修改表单（选已发布的流程与参数、时间表与接下来几次的运行时间、每次的预算、只读、连续失败上限） | 审计员以外；成员与构建者只看自己的，运维与所有者看全工作区；建一个要构建者或所有者 | `list_triggers`、`get_trigger`、`list_trigger_runs`、`preview_trigger_schedule`、`create_trigger`、`update_trigger`、`run_trigger_now`、`pause_trigger`、`resume_trigger`、`release_trigger_hold`、`delete_trigger`、`list_procedures` |
| 通知（不在导航里：铃铛「通知」底部的「查看全部通知」） | `#/work/notifications` | 自己在这个工作区的全部通知，新的在前；按对象筛选（任务、目标、动作请求、定时任务、工作区）、只看未读、加载更多；打开一条或点「标为已读」即标为已读，「全部标为已读」与铃铛同一个 | 全员，只看自己的 | `list_notifications`、`mark_notifications_read`、`get_trigger`（定时任务名） |
| 图谱 | `#/work/graph`（查询参数 `objectId`、`q`、`type`、`at`、`types`） | 对象搜索与浏览、邻居图、看某个时刻、溯源抽屉、事实核实与冲突裁决、本体类型与版本发布；页头「在 Explorer 中打开」（第三方只读图谱界面，新标签页，只在构建了该包时出现） | 全员读；发布本体版本要构建者 | `list_types`、`search`、`state_at`、`get_object`、`explain`、`graph_overview`、`graph_freshness`、`list_facts`、`verify_fact`、`attest_fact`、`invalidate_fact`、`supersede_fact`、`list_conflicts`、`resolve_conflict`、`list_ontology_versions`、`publish_ontology_version` |
| 设置 · 账户 | `#/settings`、`#/settings/account`（旧 `#/me/account` 永久保留为别名） | 显示名、登录名与平台角色（只读）、我的工作区（各自的角色，可就地切换）。API key 会话下换成「设置密码以启用密码登录」 | 全员；没有工作区的平台管理员也能打开 | `PATCH /api/auth/me`、`POST /api/auth/claim`、`get_workspace` |
| 设置 · 外观 | `#/settings/appearance` | 主题（跟随系统、浅色、深色，第 6 批）与界面语言，即点即生效，存在这台浏览器 | 全员；没有工作区也能打开 | 无 |
| 设置 · 我的智能体 | `#/settings/agent`（旧 `#/me/agent` 永久保留为别名） | 自己入口智能体的模型、能力排除清单、提示词、低风险自动批准；右侧「当前生效」。别人的由所有者在成员详情里改（第 5 批） | 全员 | `get_agent_profile`、`set_agent_profile`、`get_agent_policy`、`list_models`、`list_skills`、`list_worker_definitions`、`execution_readiness` |
| 设置 · 连接 | `#/settings/connections` | 我在各系统上的账户（本工作区从平台启用的系统；按成员各自账户执行的那些带「录入我的凭证」，用共享凭证或门自己凭证的写明不用录）；给本机的 Claude Code 等客户端签发凭证；页头的工作区菜单（属于两个以上工作区时） | 全员；签发自己的 Handle 只有所有者 | `list_available_gate_instances`、`issue_gate_credential_token`、`issue_handle` |
| 设置 · 安全 | `#/settings/security` | 密码、绑定 API key（只给密码会话）、会话凭证（列出与撤销）、这台浏览器登出 / 清除密钥 | 全员；没有工作区也能打开 | `POST /api/auth/password`、`POST /api/auth/bind-api-key`、`list_handles`、`revoke_handle` |

### 1.3 能力、管理（原「治理」组的页面，作用于当前工作区：能力目录、能力包与评测在「能力」，其余在「管理」；Explorer 外链在图谱页头，见 1.2 图谱一行）

| 导航名 | 地址 | 做什么 | 谁用 | 主要接口 |
| --- | --- | --- | --- | --- |
| 成员 | `#/govern/members` | 成员表格，角色在行内改，也可以选几个一起改；按登录名加人，分三步新建服务账号（名字与角色、授权、API key）；「角色与权限」是按能力注册表画的只读对照表；一个成员的抽屉写明实际能做什么，服务账号的还有轮换 API key 和它的会话凭证；移出一个人（服务账号是停用），已移出的人可以在这里重新加入；所有者从一个人的抽屉进入「<名字> 的智能体」（`#/govern/members/<id>/agent`，和我的智能体同一个表单） | 读：运维及以上；写：所有者 | `list_principals`、`add_member`、`create_principal`、`set_principal_role`、`rotate_api_key`、`disable_principal`、`issue_service_handle`、`list_handles`、`revoke_handle`、`lookup_users`、`list_grants`、`list_policies`、`get_agent_profile`、`grant_capability`、`audit_query` |
| 系统与授权 | `#/govern/systems`、`#/govern/systems/<门 id>`，参数 `tab`（`available`、`requests`）、`complete`、`credential`，打开的系统用 `view`（`actions`、`secret`、`address`，`access` 或不带就是授权）；旧地址 `#/govern/access` 同页 | 三个标签（第 5 批）：已接入——左边系统列表，右边打开的系统，分动作、授权（按成员、按动作）两个标签，自接的门多连接密钥、地址两个标签，最下面是断开（先看影响、键入系统名），断开后在同一处接回；可启用——待启用的平台实例、录入我的凭证；连接申请。页头「接入一个系统」向导 | 页面全员可开；授权、接入、看连接申请队列：所有者；提申请、录入自己的凭证：成员及以上 | `execution_readiness`、`list_gatekeepers`、`get_gatekeeper`、`list_grants`、`grant_capability`、`revoke_capability`、`list_connection_requests`、`request_connection`、`cancel_connection_request`、`create_connection`、`list_available_gate_instances`、`enable_gate_instance`、`request_gate_instance_enable`、`mint_connection_secret`、`rotate_connection_secret`、`issue_gate_credential_token`、`propose_gate_address_change`、`preview_gatekeeper_detach`、`detach_gatekeeper`、`reattach_gatekeeper` |
| 能力目录 | `#/govern/catalog/<标签>[/<条目>]` | 4 个标签，四类定义：Operation、Worker、Skill、流程，见 1.5 | 读：全员；提议与发布：构建者及以上 | 见 1.5 |
| 能力包 | `#/govern/catalog/installed`（默认）、`#/govern/catalog/packs[/<包名>]`、`#/govern/catalog/changes[/<记录 id>]` | 3 个标签：已安装、可安装、安装记录，见 1.5；一个包装没装，地址都是 `packs/<包名>` | 读：全员；安装、升级、撤销：所有者 | 见 1.5 |
| 评测 | `#/govern/evaluation/<suites\|drafts\|holds>[/<id>]` | 用例集与用例、试跑、同一条用例的两次试跑对比、月度评测预算、草稿评测、暂停中的封存与解除（`holds`，只有所有者和审计员有这个标签） | 读：所有人类角色；写：构建者及以上；解除封存：所有者 | `list_eval_suites`、`get_eval_suite`、`create_eval_suite`、`add_eval_case`、`edit_eval_case`、`start_eval_case_trial`、`get_eval_budget`、`list_draft_evaluations`、`start_draft_evaluation`、`list_eval_seal_holds`、`release_eval_seal_hold` |
| 模型与配额 | `#/govern/models`（`?tab=quotas`、`policies`、`agent`） | 四个标签：模型（三层「谁能选什么」加平台接入的模型，只读）、配额（花费与存储、任务两张卡，日成本和评测预算带已用；用量趋势只给所有者）、审批策略（规则表、「总是允许」清单与收回）、智能体策略；每个标签底部一行「最近变更」 | 模型、智能体策略：全员可看；配额、审批策略：运维及以上可看；修改：所有者，其他人看不到修改入口 | `list_models`、`get_agent_policy`、`set_agent_policy`、`list_quotas`、`set_quota`、`list_policies`、`set_policy` |
| 审计 | `#/govern/audit`（筛选参数 `actorPrincipalId`、`action`、`resourceType`、`resourceId`、`actingThrough`、`reads`、`actionRequestId`，时间用 `within`（`1h`、`24h`、`7d`、`30d`）或 `from`、`to`；抽屉参数 `nodeId`、`historyOf`） | 一排筛选加审计记录表格，行展开看审批上下文和原始负载；溯源、对象的历史在抽屉里；「高级」里按编号查溯源和历史、追因果、找先例；导出当前结果；保存筛选（只在这个浏览器） | 审计员、所有者；溯源全员可读 | `audit_query`、`explain`、`export_prov`、`reconstruct`、`get_action` |

### 1.4 平台管理外壳（13 项，作用于全平台，只有平台管理员；分组见 1 节开头）

| 导航名 | 地址 | 做什么 | 主要接口 |
| --- | --- | --- | --- |
| 概览 | `#/platform/overview` | 需要人处理的事项（含验收残留）、四个指标块、服务健康状态条与版本、最近平台改动、近 30 天费用、开始使用、图谱新鲜度、费用趋势、更新提醒；「刷新」 | `platform_overview`、`platform_status`、`platform_updates`、`platform_llm_usage_daily`、`list_workspaces`、`list_gate_instances`、`list_connectors` |
| 工作区 | `#/platform/workspaces`（参数 `residue`、`create`） | 建工作区、改名、停用与启用、可用模型、委派所有者、近 30 天用量、清除 | `list_workspaces`、`platform_llm_usage_daily`、`create_workspace`、`update_workspace`、`set_workspace_status`、`set_allowed_models`、`add_membership`、`set_membership_role`、`purge_workspace`、`list_platform_models` |
| 用户 | `#/platform/users` | 用户目录，可按状态和平台角色筛选：建用户、停用、重置密码、个人预算、管理成员资格、合并、清理待激活用户 | `list_users`、`platform_overview`（账户数）、`create_user`、`update_user`、`set_user_status`、`reset_user_password`、`set_user_budget`、`add_membership`、`set_membership_role`、`remove_membership`、`merge_user`、`purge_user` |
| 集成 | `#/platform/integrations`、`#/platform/integrations/<门实例 id>`（参数 `tab`、`preset`） | 4 个标签：接入包（模式、允许调用的操作）、门实例、自己接入的门、外部运行时；「接入一个系统」向导 | `list_connectors`、`set_connector_mode`、`list_gate_instances`、`create_gate_instance`、`update_gate_instance`、`test_gate_instance`、`confirm_gate_manifest`、`issue_gate_host_token`、`suspend_self_connection`、`resume_self_connection`、`approve_gate_address_change`、`list_external_runtimes`、`revoke_external_runtime` |
| 管理员智能体 | `#/platform/admin-agent[/<试验工作区 id>[/targets]]` | 管理员智能体在每个试验工作区能否启动及原因、目标工作区、会话、停止、打开管理员对话 | `get_admin_agent_status`、`set_admin_agent_targets`、`stop_admin_agent` |
| 管理员提案 | `#/platform/admin-proposals[/<id>]`、`#/platform/admin-proposals/records[/<id>]` | 2 个标签：提案（平台部分的审阅、应用、驳回、撤回）、平台变更记录（含撤销） | `list_admin_proposals`、`preview_platform_segment`、`apply_platform_segment`、`reject_platform_segment`、`withdraw_admin_proposal`、`list_platform_change_segments`、`roll_back_platform_change_segment`、`export_admin_proposal_pack` |
| 模块 | `#/platform/modules` | 部署自带的模块与版本、安装数、新工作区默认模块、额外能力包 | `list_modules`、`set_default_modules` |
| 模型与供应商 | `#/platform/models`（参数 `new`、`provider`） | 供应商增删改、连通性测试、停用、密钥录入（只写不读）、哪些工作区能用、默认模型、每个工作区能用哪些模型 | `issue_llm_admin_token` 取短期令牌，再调 `/api/llm-admin/*` |
| 平台设置 | `#/platform/settings` | 版本与上次修改时间、站点、智能体全局指令、默认值、定时任务、对话附件、环境管理员（只读） | `get_platform_settings`、`update_platform_settings` |
| 运行层 | `#/platform/runtime` | 活动镜像与回滚、镜像清单、常驻容器与待重建、运行时版本漂移 | `runtime_inventory`、`list_runtime_images`、`set_active_runtime_image`、`rollback_runtime_image`、`roll_entry_containers`、`pi_drift` |
| 运行状态 | `#/platform/status` | 服务健康状态条与逐个服务、备份新鲜度、版本信息、附件处理、30 天用量、最近 50 条平台审计；30 秒自动刷新 | `platform_status` |
| 平台审计 | `#/platform/audit` | 平台范围的审计流：按谁、动作、目标用户、目标工作区、经由筛选，读操作默认不显示；行展开看详情，导出当前结果 | `platform_audit_query`、`list_users`、`list_workspaces` |
| 验收残留 | `#/platform/residue` | 跨类别汇总测试留下的工作区、草稿定义、已退出容器；只读，工作区与容器链到各自的页面（草稿只有提议者本人能丢弃） | `list_workspaces`、`platform_draft_residue`、`runtime_inventory` |

### 1.5 页内标签（现有的第二层）

| 页面 | 标签 | 地址片段 | 主要接口 |
| --- | --- | --- | --- |
| 能力目录 | Operation | `operations` | `list_operations`、`publish_operation`、`deprecate_operation`、`update_operation_description` |
| 能力目录 | Worker | `workers` | `list_worker_definitions`、`propose_worker_definition`、`publish_worker_definition`、`get_combination_candidates`、`propose_entry_template_upgrade` |
| 能力目录 | Skill | `skills` | `list_skills`、`propose_skill`、`publish_skill`、`deprecate_skill`、`reject_draft` |
| 能力目录 | 流程 | `procedures` | `list_procedures`、`propose_procedure`、`publish_procedure`、`deprecate_procedure` |
| 能力包 | 已安装 | `installed` | `list_packs`、`preview_pack_install`、`install_pack` |
| 能力包 | 可安装 | `packs`（旧名 `modules` 仍可用） | 同上 |
| 能力包 | 安装记录 | `changes` | `list_change_segments`、`get_change_segment`、`preview_roll_back_change_segment`、`roll_back_change_segment`、`verify_change_segment` |
| 审批中心 | 管理员提案（只给所有者；旧地址 `#/govern/catalog/proposals[/<段 id>]` 替换到这里） | `?tab=proposals[&item=<段 id>]` | `list_admin_proposal_segments`、`preview_admin_proposal_segment`、`apply_admin_proposal_segment`、`reject_admin_proposal_segment` |
| 评测 | 用例集、草稿评测、暂停中的封存 | `suites`、`drafts`、`holds` | 见 1.3 |
| 集成 | 连接器、门实例、自己接入的门、外部运行时 | `?tab=connectors\|instances\|self\|runtimes` | 见 1.4 |
| 管理员提案（平台） | 提案、平台变更记录 | 路径段 `records` | 见 1.4 |

### 1.6 体量最大的页面文件

这几页改动风险最高；方案（第 5.3 节）建议先拆分、再搬入口。行数是 `wc -l` 的结果。

| 文件 | 行数 | 说明 |
| --- | --- | --- |
| `components/CatalogPage.tsx` | 153 | 页头、标签条与各标签的切换；四种定义各在 `catalog/` 下一个文件（`OperationsTab` 1217、`SkillsTab` 824、`ProceduresTab` 794、`WorkersTab` 1524 行），几个标签共用的部分在 `catalog/CatalogTabParts.tsx`（652 行，第 4a 批）；四条发布路径的发布确认在 `catalog/PublishConfirm.tsx`（C-001） |
| `components/platform/PlatformIntegrationsPage.tsx` | 1463 | 4 个标签的界面都在这里 |
| `components/systems/SystemsPage.tsx` | 1585 | 系统列表加详情的状态、连接申请、待启用实例、向导入口挤在一页 |
| `components/platform/PlatformRuntimePage.tsx` | 998 |  |
| `components/platform/PlatformOverviewPage.tsx` | 966 |  |
| `components/platform/PlatformModelsPage.tsx` | 945 |  |
| `components/ApprovalQueuePage.tsx` | 778 | 审批行为所在，重构中不改逻辑 |
| `components/AccountPage.tsx` | 659 | 设置页的主要来源 |

## 2. web-e2e 覆盖矩阵

每个路由的「页面在不在、排版变没变」都有门禁，主流程有旅程覆盖；缺的是设置类页面的行为、评测页的全部写操作，和 59 个写能力。

套件在 `packages/web/e2e/`，由 `.github/workflows/e2e.yml` 在 CI 里起一套临时栈（智能体运行时是只会回显的假实现）跑。分四层：

| 层 | 位置 | 守什么 |
| --- | --- | --- |
| 门禁 | `e2e/00-gates/` | `surfaces.ts` 列出每个静态路由，逐个在 1440、1280、768 三个宽度做截图比对、axe 无障碍、文案扫描；基线 111 张截图加两个 JSON 棘轮 |
| 功能 spec | `e2e/*.spec.ts`（30 个） | 单页或单功能的行为 |
| 旅程 | `e2e/journeys/`（① 到 ⑲，19 条） | 一个人从头到尾把一件事做完，写操作由真实内核答复 |
| 韧性 | `e2e/resilience/`（2 个） | 内核重启、断网、切换工作区 |

另有一份机器可核对的覆盖账本：`docs/contracts/capability-matrix.yaml`。它给每个能力记「控制台有没有入口」和「e2e 有没有经控制台调到」，web-e2e 跑完时由 `scripts/guards/capability-matrix.mjs` 核对。当前：243 个能力有控制台入口；其中有副作用的 129 个里，73 个被 e2e 走到，56 个豁免（遗留 657，只减不增）。

### 2.1 关键流程

| 流程 | 覆盖 | 由谁覆盖 | 缺口 |
| --- | --- | --- | --- |
| 登录 | 有 | `login.spec.ts`：首次登录强制改密、密码登录与登出、临时密码、「还没有工作区」页复制登录名并在加入后刷新进入、5 次错误锁定且页面不区分锁定与账户不存在；`explorer.spec.ts`：Cookie 与登出；API key 登录是多数 spec 的前置步骤 | API key 认领成密码账户、绑定 API key 没有用例 |
| 审批 | 有 | `approvals.spec.ts`（队列批准后对话卡片同步、按授权分队列、总是允许、在队列里带理由拒绝）、`approval-failure-reason.spec.ts`、旅程 ③（桌面与 768）、门禁里的待审批详情状态 | 对话里的内联卡片只覆盖批准 |
| 目标与步骤 | 读与主路径有 | `goals.spec.ts`、`goal-detail.spec.ts`（11 条，1440 与 390）、`chat-goal.spec.ts`、旅程 ⑪（确认、锁定与解除、修订计划，真实内核）、旅程 ⑯ | `goal-detail` 与 `chat-goal` 的读是浏览器内替身数据；`cancel_goal`、`end_goal`、`resume_goal`、`reject_goal`、`confirm_goal_acceptance`、`decide_plan_revision`、`approve_step_trial`、`reconcile_goal_action` 未走到 |
| 管理员智能体提案 | 有 | 旅程 ⑨（试验工作区、目标、平台部分与工作区部分分别应用）、⑩（提议装能力包并撤销）、⑭（能力包的一生） | `reject_admin_proposal_segment`、`reject_platform_segment`、`withdraw_admin_proposal`、`roll_back_platform_change_segment`、`stop_admin_agent` 未走到 |
| 凭据与门接入 | 有，最厚 | `gate-host.spec.ts`（建实例、录入共享凭证、测试连接）、`integrations.spec.ts`（11 条）、`connection-request-link.spec.ts`、旅程 ②、⑬（自接门、轮换密钥、暂停恢复、换地址、断开与接回）、⑦（供应商密钥）、⑰ | 成员「录入我的凭证」（`issue_gate_credential_token`）、`revoke_capability`、`delete_gate_instance`、`publish_manifest` 未走到 |
| 用户设置 | 有 | `settings-account.spec.ts`（新所有者用密码会话：改显示名并刷新后仍在、在账户页改密码后用新密码登录、签发自己的 Handle 并在「会话凭证」里撤销、保存智能体配置并刷新后仍在）；门禁；`governance.spec.ts`「我的智能体能加载模型列表」；`catalog.spec.ts` 断言新 Skill 出现在我的智能体；`nav-drawer.spec.ts` 用到英文界面 | API key 认领成密码账户、绑定 API key 仍没有用例 |

### 2.2 按页面

「门禁」列指截图、axe、文案三道，所有页面都有，下表不再重复。

| 页面 | 功能 spec | 旅程 | 没有被 e2e 走到的写操作 |
| --- | --- | --- | --- |
| 对话 | `chat`、`chat-reply`（一轮回复从思考到答完、停下的几种样子、消息上的复制、引用、再问一次、各宽度不溢出，替身数据）、`chat-composer`（空白对话的开头、运行中先写下一条、停止后的焦点、手机宽度的顶栏）、`chat-list-collapse`、`chat-goal`、`chat-agent-reconnecting`、`chat-model-refused`、`chat-turn-not-started` | ①、④ | `stop_agent`、`mark_turn_outcome` |
| 审批中心 | `approvals`、`approval-failure-reason` | ③ | 无 |
| 目标 | `goals`、`goal-detail` | ⑪、⑯ | 见 2.1 |
| 任务与定时 | `tasks` | ① | `cancel_task` |
| 任务与定时 · 定时任务 | 无 | ⑲ | 无 |
| 通知 | `notifications` | 无 | 无 |
| 图谱 | `graph`、`explorer` | ④ | `verify_fact`、`attest_fact`、`invalidate_fact`、`supersede_fact`、`resolve_conflict`、`publish_ontology_version` |
| 设置 · 我的智能体 | `governance`（仅加载）、`settings-account` | ⑧（仅打开） | 无 |
| 设置 · 账户、外观、连接、安全 | `settings-account` | ⑧（仅打开） | `POST /api/auth/claim`、`POST /api/auth/bind-api-key` |
| 成员 | `governance` | ⑥、⑱ | 无 |
| 系统与授权 | `governance`、`connection-request-link`、`integrations`、`gate-host` | ①、②、⑫、⑬、⑰ | `revoke_capability`、`issue_gate_credential_token`、`publish_manifest` |
| 能力目录 | `catalog`、`entry-template`、`procedure-template`、`gate-absence`、`modules` | ⑨、⑩、⑫、⑭、⑮、⑯、⑰ | `reject_admin_proposal_segment`、`verify_change_segment` |
| 评测 | 无 | ⑧（仅打开） | 全部 12 个：建用例集、加改退用例、试跑、草稿评测、解除封存等 |
| 模型与配额 | `approvals`、`chat-model-refused`（间接） | ⑧（仅打开） | `set_agent_policy`、`set_policy`、`set_quota` |
| 审计 | `audit`（5 条） | ④ | 只读页，无 |
| 平台 · 概览 | `login`、`provider-health` | ⑤ | 只读页，无 |
| 平台 · 工作区 | `workspaces`（7 条）、`modules` | ⑤、⑨ | `update_workspace`、`set_allowed_models`、`purge_workspace` |
| 平台 · 用户 | `workspaces`（建用户）、`login`（打开） | ⑥、⑱ | `update_user`、`set_user_status`、`reset_user_password`、`set_user_budget`、`merge_user`、`purge_user` |
| 平台 · 集成 | `integrations`、`gate-host` | ⑬ | `delete_gate_instance` |
| 平台 · 管理员智能体 | 无 | ⑨、⑩ | `stop_admin_agent` |
| 平台 · 管理员提案 | 无 | ⑨、⑩、⑭ | `reject_platform_segment`、`withdraw_admin_proposal`、`roll_back_platform_change_segment` |
| 平台 · 模块 | `modules` | ⑭ | `set_default_modules` |
| 平台 · 模型与供应商 | `default-model`、`provider-health` | ⑦ | 不在能力矩阵内（走 `/api/llm-admin/*`） |
| 平台 · 平台设置 | `workspaces`（仅打开） | ⑲（定时任务的开关） | 无 |
| 平台 · 运行层 | `runtime`（空态） | 无 | `set_active_runtime_image`、`rollback_runtime_image`、`roll_entry_containers` |
| 平台 · 运行状态 | `status` | 无 | 只读页，无 |
| 平台 · 平台审计 | `workspaces`（仅打开） | 无 | 只读页，无 |
| 平台 · 验收残留 | 无 | ⑤ | 只读页，无 |
| 外壳与导航 | `nav-drawer`、`sidebar-rail`（收起、1280×560、断线横条）、`route-chunk-reload`、`notifications`（铃铛的「通知」与通知页） | ⑥、⑧，韧性两个 | 不适用 |

### 2.3 与导航绑定的测试资产

导航一改，下面这些会一起变，需要同一个 PR 里更新。

- `e2e/00-gates/surfaces.ts`：路由清单按工作区控制台与平台管理外壳枚举，新增或改名的面要加进来。
- 111 张截图基线：侧栏出现在每一张里，侧栏一改全部要重出。基线只能在 CI 的 Linux 上生成，流程在 `docs/runbooks/web-console.md`（手动触发 `e2e.yml`，`update_baselines=true`）。
- 导航：spec 去某一页一律经 `e2e/lib/nav.ts` 的 `clickNav` / `navLink`（按「Sections」导航里的可见标签找，`journeys/helpers.ts` 的 `goToByLabel` 也走它），导航一改只改这一个文件。第 1 批起 `clickNav` 会在两个外壳之间自动切换（进平台管理走用户菜单，回来走「返回 <工作区名>」）；≤960px 时先把抽屉里收起的组展开。「新对话」用 `newChatButton`，切换工作区用 `e2e/lib/workspace-switcher.ts`；登出一律用 `signOut`，登录完成的标志用 `userMenuButton`（两个外壳里都有）。仍直接用的定位器：`nav-section-<组>`（`work`、`approve`、`capability`、`manage`、`personal` 与平台的六组）、`nav-back-to-workspace`，旅程 ⑧ 按 `nav-` 前缀枚举侧栏项，以及 `workspace-switcher`、`role-badge`、`ws-status`、`current-user`。
- 旅程 ⑧：逐角色打开工作区控制台里看得到的每一页，断言零 403、没有死路。分组名和可见性一变它就要改，它也是新结构最好的回归网。
- 单元测试：`Sidebar.test.tsx`（817 行）、`AppShell.test.tsx`、`routes.default-landing.test.ts`、`role-gating.guard.test.ts`、`narrow-tables.guard.test.ts`。
