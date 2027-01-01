import type { Translate } from './i18n.js';
import { ownEntry } from './own.js';

/**
 * lib/capability-labels: human copy for the names the kernel puts on the wire as identifiers —
 * every `CAPABILITY_REGISTRY` capability name (`list_platform_models`, `approve`, `<gate>.<op>`),
 * every lifecycle audit action (`lib/audit.ts` `AUDIT_LIFECYCLE_ACTIONS`: `action_request.approve`,
 * `task.complete`, …) and the other literal `action` strings the kernel (and its migrations) write
 * into audit rows — the platform audit stream's `platform.*` / `cli.*` / `workspace.created` rows
 * and a few workspace ones (`operation.description_updated`, `draft.expired`, …). The audit lists
 * and the Worker capability checklist show `actionLabel` (a short verb-first name) with
 * `actionHint` (one line of what it does / what it changes) instead of the raw snake_case name.
 *
 * Capabilities read as commands ("批准动作请求"); audit events that are not capability names read
 * as things that happened ("动作请求已批准"). Terminology follows the console: 门 / 门实例, 接入包,
 * 动作请求, 流程, Skill, 事实, 成员, 授权, 审批, 供应商, 外部运行时, 智能体.
 *
 * Pure data plus two lookups; the active language is picked by the caller's `t`, same as
 * `lib/labels.ts`. An unknown name (a capability added to the registry before its copy, an audit
 * action this table does not know yet) falls back to the raw name — never a blank cell.
 */
export interface ActionCopy {
  /** Short Chinese label, verb first (2–10 characters). */
  readonly zh: string;
  /** Short English label, sentence case (2–5 words). */
  readonly en: string;
  /** One Chinese sentence: what it does and, for a write, what it changes. */
  readonly zhHint: string;
  /** The English counterpart of `zhHint`. */
  readonly enHint: string;
}

/** Keyed by capability name or lifecycle / platform audit action. */
export const ACTION_COPY: Readonly<Record<string, ActionCopy>> = {
  // -----------------------------------------------------------------------------------------
  // Capabilities — chat
  // -----------------------------------------------------------------------------------------
  list_chats: {
    zh: '查看对话列表',
    en: 'List chats',
    zhHint: '列出你的对话，最新的在前。',
    enHint: 'Lists your chats, newest first.',
  },
  new_chat: {
    zh: '新建对话',
    en: 'New chat',
    zhHint: '为你创建一个新的私有对话。',
    enHint: 'Creates a new private chat for you.',
  },
  send_chat_message: {
    zh: '发送对话消息',
    en: 'Send chat message',
    zhHint: '在对话里发消息，并开始新一轮回复。',
    enHint: 'Sends a message on a chat and starts a new turn.',
  },
  stop_agent: {
    zh: '停止回复',
    en: 'Stop reply',
    zhHint: '停止对话里正在进行的这一轮。',
    enHint: 'Stops the turn in progress on a chat.',
  },
  get_chat_history: {
    zh: '读取对话记录',
    en: 'Read chat history',
    zhHint: '分页读取对话里已保存的消息。',
    enHint: "Pages through a chat's saved messages.",
  },
  subscribe_chat: {
    zh: '订阅对话更新',
    en: 'Subscribe to chat',
    zhHint: '订阅对话的实时事件，不漏掉消息。',
    enHint: "Subscribes to a chat's live events so nothing is missed.",
  },
  archive_chat: {
    zh: '归档对话',
    en: 'Archive chat',
    zhHint: '归档对话，默认列表里不再显示。',
    enHint: 'Archives a chat; it leaves the default list.',
  },
  unarchive_chat: {
    zh: '恢复对话',
    en: 'Restore chat',
    zhHint: '把已归档的对话恢复到列表。',
    enHint: 'Restores an archived chat to the list.',
  },
  rename_chat: {
    zh: '重命名对话',
    en: 'Rename chat',
    zhHint: '修改对话标题，之后不再自动改名。',
    enHint: "Sets a chat's title; it is no longer auto-titled.",
  },
  list_chat_turns: {
    zh: '查看对话轮次',
    en: 'List chat turns',
    zhHint: '列出对话每一轮的状态、所循流程与结果。',
    enHint: "Lists each turn's status, procedure followed and outcome.",
  },
  get_turn_tool_calls: {
    zh: '查看本轮工具调用',
    en: "Read a turn's tool calls",
    zhHint: '列出智能体某一轮调用过的工具和结果（存下时已遮蔽），只给能读这个对话的人。',
    enHint:
      'Lists the tools an agent called in one turn and their results (redacted when stored), for people who can read the chat.',
  },
  mark_turn_outcome: {
    zh: '标记本轮是否达成',
    en: 'Mark turn outcome',
    zhHint: '标记自己发起的一轮是否达成目标。',
    enHint: 'Marks whether your own turn achieved its goal.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — notifications (CB7: each person's own, in the bell)
  // -----------------------------------------------------------------------------------------
  list_notifications: {
    zh: '查看通知',
    en: 'List notifications',
    zhHint: '列出发给自己的站内通知和未读数。',
    enHint: 'Lists your own in-app notifications and how many are unread.',
  },
  mark_notifications_read: {
    zh: '标记通知已读',
    en: 'Mark notifications read',
    zhHint: '把自己的几条通知，或到某一条为止的全部通知，标为已读。',
    enHint: 'Marks some of your notifications, or all up to one, as read.',
  },

  // Capabilities — scheduled tasks (C-006: a person's Trigger, its revisions and its runs)
  list_triggers: {
    zh: '查看定时任务',
    en: 'List scheduled tasks',
    zhHint: '列出定时任务：操作员和所有者看全部，其他人只看自己的。',
    enHint: 'Lists scheduled tasks: operators and owners see all, others their own.',
  },
  get_trigger: {
    zh: '查看定时任务详情',
    en: 'View scheduled task',
    zhHint: '读一个定时任务和它的每一版修订。',
    enHint: 'Reads one scheduled task and every revision of it.',
  },
  list_trigger_runs: {
    zh: '查看定时任务的运行记录',
    en: 'List scheduled task runs',
    zhHint: '列出一个定时任务每次到点或手动运行的结果，跳过的也在内。',
    enHint: 'Lists each time a scheduled task came due or was run, skipped ones included.',
  },
  preview_trigger_schedule: {
    zh: '预览运行时间',
    en: 'Preview run times',
    zhHint: '由平台算出一个时间安排接下来的几次运行时刻。',
    enHint: 'Has the platform compute the next times a schedule fires.',
  },
  create_trigger: {
    zh: '新建定时任务',
    en: 'Create scheduled task',
    zhHint: '到点以自己的名义、在预算内发起目标。',
    enHint: 'Starts a goal in your name, within a budget, at the times you set.',
  },
  update_trigger: {
    zh: '修改定时任务',
    en: 'Edit scheduled task',
    zhHint: '改自己的定时任务，留下一版新的修订。',
    enHint: 'Changes your scheduled task as a new revision.',
  },
  pause_trigger: {
    zh: '暂停定时任务',
    en: 'Pause scheduled task',
    zhHint: '它不再到点发起，直到创建人恢复；所有者暂停别人的会锁定，解除后创建人才能恢复。',
    enHint:
      'Stops it firing until its creator resumes it; an owner pausing someone else’s locks it until an owner lifts the lock.',
  },
  resume_trigger: {
    zh: '恢复定时任务',
    en: 'Resume scheduled task',
    zhHint: '创建人让暂停的定时任务从下一次到点起恢复运行；被所有者锁定的要先解除。',
    enHint:
      'Its creator makes a paused scheduled task fire again from its next time; a locked one needs the lock lifted first.',
  },
  release_trigger_hold: {
    zh: '解除定时任务锁定',
    en: 'Lift scheduled task lock',
    zhHint: '工作区所有者解除对定时任务的锁定；它仍是暂停状态，由创建人决定是否恢复。',
    enHint:
      'The workspace owner lifts the lock on a scheduled task; it stays paused for its creator to resume.',
  },
  delete_trigger: {
    zh: '删除定时任务',
    en: 'Delete scheduled task',
    zhHint: '它不再运行；已有的运行记录、目标和审计都保留。',
    enHint: 'It never runs again; its runs, goals and audit stay.',
  },
  run_trigger_now: {
    zh: '立即运行定时任务',
    en: 'Run scheduled task now',
    zhHint: '在时间安排之外运行一次，和到点时一样先过各项检查（预算、上一次是否还在跑等）。',
    enHint:
      'Runs it once outside its schedule, through the same checks as a scheduled run (budget, whether the last one is still running).',
  },
  propose_trigger: {
    zh: '提议定时任务',
    en: 'Propose scheduled task',
    zhHint: '入口智能体替人提出定时任务或修改，本人确认后才生效。',
    enHint:
      'The entry agent proposes a scheduled task or a change; it takes effect only once its person confirms it.',
  },
  confirm_trigger: {
    zh: '确认定时任务提议',
    en: 'Confirm scheduled task proposal',
    zhHint: '本人确认入口智能体替自己提出的定时任务或修改。',
    enHint: 'Confirms a scheduled task or change your entry agent proposed for you.',
  },
  reject_trigger: {
    zh: '拒绝定时任务提议',
    en: 'Reject scheduled task proposal',
    zhHint: '本人拒绝入口智能体替自己提出的定时任务或修改。',
    enHint: 'Turns down a scheduled task or change your entry agent proposed for you.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — chat attachments (C-005)
  // -----------------------------------------------------------------------------------------
  list_chat_attachments: {
    zh: '查看对话附件',
    en: 'List chat attachments',
    zhHint: '列出一个对话里的附件和各自的状态，不含文件内容。',
    enHint: 'Lists the files put into a chat and where each stands, without their content.',
  },
  get_attachment: {
    zh: '查看附件',
    en: 'View attachment',
    zhHint: '看一个附件的文件名、大小、状态和读出的概况，不含文件内容。',
    enHint:
      'Shows one attachment’s name, size, status and what reading it found, without its content.',
  },
  read_attachment: {
    zh: '读取附件内容',
    en: 'Read attachment',
    zhHint: '按行、页或工作表读附件的一段文字；只有上传的人（或代表上传人的智能体）能读。',
    enHint:
      'Reads part of an attachment’s text by lines, pages or worksheet rows; only its uploader, or their agent, may.',
  },
  remove_attachment: {
    zh: '移除附件',
    en: 'Remove attachment',
    zhHint:
      '删掉附件的内容，上传人或工作区所有者可以移除；对话里留着「曾有这个附件」，已经读过的记录不变。',
    enHint:
      'Deletes an attachment’s content; its uploader or a workspace owner may. The chat still shows it was there, and what was already read stays recorded.',
  },
  get_attachment_limits: {
    zh: '查看附件上限',
    en: 'View attachment limits',
    zhHint: '上传和发送前要遵守的大小、数量上限，现在能传哪些类型，以及工作区的附件配额。',
    enHint:
      'The size and count limits for uploads and messages, which file types you can upload now, and the workspace’s attachment quota.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — ontology
  // -----------------------------------------------------------------------------------------
  publish_ontology_version: {
    zh: '发布本体版本',
    en: 'Publish ontology version',
    zhHint: '把你的本体草稿发布为工作区生效版本。',
    enHint: 'Publishes your ontology draft as the live version.',
  },
  propose_ontology_change: {
    zh: '提议本体变更',
    en: 'Propose ontology change',
    zhHint: '起草一份本体变更，发布前只有你可见。',
    enHint: 'Drafts an ontology change only you can see until published.',
  },
  get_type: {
    zh: '查看类型定义',
    en: 'Read type definition',
    zhHint: '读取一个对象、关系或动作类型的定义。',
    enHint: 'Reads one object, link or action type definition.',
  },
  list_types: {
    zh: '查看类型清单',
    en: 'List types',
    zhHint: '列出已发布本体里的类型定义。',
    enHint: 'Lists the type definitions in the published ontology.',
  },
  validate: {
    zh: '校验关系类型',
    en: 'Validate link type',
    zhHint: '检查候选关系是否符合本体的类型约束。',
    enHint: "Checks a candidate link against the ontology's type rules.",
  },
  list_ontology_versions: {
    zh: '查看本体版本',
    en: 'List ontology versions',
    zhHint: '列出已发布的本体版本和你自己的草稿。',
    enHint: 'Lists published ontology versions and your own drafts.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — graph
  // -----------------------------------------------------------------------------------------
  get_object: {
    zh: '查看对象',
    en: 'Read object',
    zhHint: '读取一个对象及其当前属性。',
    enHint: 'Reads one object with its current properties.',
  },
  traverse: {
    zh: '沿关系遍历',
    en: 'Traverse links',
    zhHint: '从一个对象出发，沿关系向外走几跳。',
    enHint: 'Walks links outward from an object for a few hops.',
  },
  search: {
    zh: '搜索对象',
    en: 'Search objects',
    zhHint: '按属性或标识里的文字搜索对象。',
    enHint: 'Searches objects by text in their properties or identity.',
  },
  list_facts: {
    zh: '按关系查事实',
    en: 'List facts by link type',
    zhHint: '列出某一种关系的全部有效事实。',
    enHint: 'Lists every active fact of one link type.',
  },
  state_at: {
    zh: '查看历史状态',
    en: 'Read past state',
    zhHint: '读取对象在某一时刻的状态。',
    enHint: "Reads an object's state as of a given moment.",
  },
  graph_freshness: {
    zh: '查看数据新鲜度',
    en: 'Check data freshness',
    zhHint: '查看各来源最近一次观测是否已经过旧。',
    enHint: "Shows whether each source's latest observation is stale.",
  },
  graph_overview: {
    zh: '查看图谱概况',
    en: 'Graph overview',
    zhHint: '按关系类型统计当前有效的事实数。',
    enHint: 'Counts the active facts per link type.',
  },
  find_operations: {
    zh: '按需查找操作',
    en: 'Find operations',
    zhHint: '按需求关键词查找你有权使用的门操作。',
    enHint: 'Finds the gate operations you may use, by keyword.',
  },
  find_workers: {
    zh: '查找 Worker 定义',
    en: 'Find Worker definitions',
    zhHint: '按关键词查找已发布的 Worker 定义。',
    enHint: 'Finds published Worker definitions by keyword.',
  },
  find_procedures: {
    zh: '查找流程',
    en: 'Find procedures',
    zhHint: '按关键词查找已发布的流程。',
    enHint: 'Finds published procedures by keyword.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — gate
  // -----------------------------------------------------------------------------------------
  observe_operation: {
    zh: '运行门的读操作',
    en: 'Run gate read operation',
    zhHint: '在门上运行一个只读操作，并记录返回的数据。',
    enHint: 'Runs a read-only operation on a gate and records what it returns.',
  },
  '<gate>.<op>': {
    zh: '门的读操作工具',
    en: 'Gate read tool',
    zhHint: '门的只读操作映射成的工具，调用时直接执行。',
    enHint: "A gate's read-only operation exposed as a tool; runs directly.",
  },
  '<gate>.<op>:execute': {
    zh: '门的写操作工具',
    en: 'Gate write tool',
    zhHint: '门的写操作映射成的工具，每次调用都转为动作请求。',
    enHint: "A gate's write operation exposed as a tool; each call becomes an action request.",
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — connection
  // -----------------------------------------------------------------------------------------
  request_connection: {
    zh: '申请接入系统',
    en: 'Request connection',
    zhHint: '提议接入一个新系统，由人来填写凭证。',
    enHint: 'Proposes connecting a new system; a person fills in the credentials.',
  },
  create_connection: {
    zh: '注册门',
    en: 'Register gate',
    zhHint: '用地址和凭证注册一个门，凭证直接交给门。',
    enHint: 'Registers a gate by address; credentials go straight to the gate.',
  },
  mint_connection_secret: {
    zh: '生成连接密钥',
    en: 'Mint connection secret',
    zhHint: '为即将接入的门生成连接密钥，只显示一次。',
    enHint: 'Mints a connection secret for a gate about to connect; shown once.',
  },
  rotate_connection_secret: {
    zh: '重新签发连接密钥',
    en: 'Rotate connection secret',
    zhHint: '为门签发新的连接密钥，旧密钥立即失效。',
    enHint: 'Issues a new connection secret; the old one stops working at once.',
  },
  // Legacy 701: moving a self-connected gate to a new address.
  preview_gate_address_change: {
    zh: '预览更换门地址',
    en: 'Preview gate address change',
    zhHint: '用新地址和新连接密钥读新主机的接口清单，列出会跟着门走的授权；不写任何东西。',
    enHint:
      'Reads the new host’s manifest with the new connection secret and lists what follows the gate there; writes nothing.',
  },
  propose_gate_address_change: {
    zh: '申请更换门地址',
    en: 'Propose gate address change',
    zhHint: '申请把自己接入的门换到新地址，交平台管理员批准，24 小时内有效。',
    enHint:
      'Asks the platform administrator to move a self-connected gate to a new address; open for 24 hours.',
  },
  withdraw_gate_address_change: {
    zh: '撤回门地址申请',
    en: 'Withdraw gate address change',
    zhHint: '撤回还没被决定的更换门地址申请。',
    enHint: 'Withdraws a proposal to move a gate that is not decided yet.',
  },
  publish_manifest: {
    zh: '发布接口清单',
    en: 'Publish manifest',
    zhHint: '发布门接口清单里的全部草稿操作。',
    enHint: "Publishes every draft operation in a gate's manifest.",
  },
  connect_gatekeeper: {
    zh: '授权使用门',
    en: 'Grant gate to agent',
    zhHint: '允许某个用户的入口 agent 使用一个已有的门。',
    enHint: "Lets a user's entry agent use an existing gate.",
  },
  // C-011: the workspace's use of the whole gate, not one member's (`revoke_capability`).
  preview_gatekeeper_detach: {
    zh: '预览断开系统',
    en: 'Preview disconnecting a system',
    zhHint: '列出断开一个系统会结束什么、哪些还在用它；不写任何东西。',
    enHint: 'Lists what disconnecting a system ends and what still uses it; writes nothing.',
  },
  detach_gatekeeper: {
    zh: '断开系统',
    en: 'Disconnect a system',
    zhHint: '让本工作区不再调用一个门：撤销授权和自动批准，驳回待审批的请求；什么都不删。',
    enHint:
      'Stops this workspace calling a gate: revokes its grants and automatic approvals and rejects its pending requests; deletes nothing.',
  },
  reattach_gatekeeper: {
    zh: '重新接回系统',
    en: 'Reconnect a system',
    zhHint: '接回本工作区断开过的门；授权和自动批准要重新给。',
    enHint:
      'Reconnects a gate this workspace disconnected; grants and automatic approvals are given anew.',
  },
  list_connection_requests: {
    zh: '查看连接申请',
    en: 'List connection requests',
    zhHint: '列出连接申请，可按状态筛选。',
    enHint: 'Lists connection requests, optionally by status.',
  },
  cancel_connection_request: {
    zh: '取消连接申请',
    en: 'Cancel connection request',
    zhHint: '取消一条仍在等待处理的连接申请。',
    enHint: 'Cancels a connection request that is still pending.',
  },
  list_gatekeepers: {
    zh: '查看门列表',
    en: 'List gates',
    zhHint: '列出本工作区注册的所有门。',
    enHint: 'Lists every gate registered in this workspace.',
  },
  issue_service_handle: {
    zh: '签发外部运行时凭证',
    en: 'Issue service Handle',
    zhHint: '为服务账号签发长期有效的 Handle 凭证。',
    enHint: 'Issues a long-lived Handle for a service account.',
  },
  list_available_gate_instances: {
    zh: '查看可启用门实例',
    en: 'List available gate instances',
    zhHint: '列出平台预置、本工作区可以启用的门实例。',
    enHint: 'Lists the platform gate instances this workspace can enable.',
  },
  request_gate_instance_enable: {
    zh: '申请启用门实例',
    en: 'Ask to enable gate instance',
    zhHint: '向工作区所有者申请，在本工作区启用一个平台门实例；同一个门只留一条待处理的申请。',
    enHint:
      'Asks the workspace owner to enable a platform gate instance here; one open request per gate.',
  },
  enable_gate_instance: {
    zh: '启用门实例',
    en: 'Enable gate instance',
    zhHint: '在本工作区启用平台门实例，并发布它的操作。',
    enHint: 'Enables a platform gate instance here and publishes its operations.',
  },
  preview_gate_instance_enable: {
    zh: '预览启用门实例',
    en: 'Preview gate enable',
    zhHint: '只读预览：启用这个门实例会做什么。',
    enHint: 'Read-only preview of what enabling a gate instance would do.',
  },
  refresh_operation_governance: {
    zh: '同步操作治理设置',
    en: 'Sync operation governance',
    zhHint:
      '按门当前的公告（自己接入的门：门现在运行的清单）更新已部署操作的模式与影响面，并为定义变了的操作打开修订草稿。',
    enHint:
      "Updates deployed operations' mode and blast radius to the gate's announcement (for a self-connected gate, what it runs now) and opens revision drafts for changed definitions.",
  },
  preview_gatekeeper_resync: {
    zh: '预览门清单同步',
    en: 'Preview gate manifest sync',
    zhHint: '只读预览：重新读取自己接入的门现在运行的清单，和已发布的操作对比。',
    enHint:
      'Read-only: re-reads what a self-connected gate runs now and compares it with the published operations.',
  },
  issue_gate_credential_token: {
    zh: '签发凭证录入令牌',
    en: 'Issue credential token',
    zhHint: '签发5分钟令牌，让浏览器把你的凭证直接交给门宿主。',
    enHint: 'A 5-minute token to post your own credential straight to the gate host.',
  },
  get_gatekeeper: {
    zh: '查看门详情',
    en: 'Read gate',
    zhHint: '读取一个门及其操作和健康状态。',
    enHint: 'Reads one gate with its operations and live health.',
  },
  list_operations: {
    zh: '查看操作目录',
    en: 'List operations',
    zhHint: '跨门列出操作，可按门或名称筛选。',
    enHint: 'Lists operations across gates, filterable by gate or name.',
  },
  get_operation_stats: {
    zh: '查看操作统计',
    en: 'Operation stats',
    zhHint: '统计近期每个操作的调用、批准与拒绝次数。',
    enHint: 'Counts recent calls, approvals and rejections per operation.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — meta (operations, skills, procedures, facts)
  // -----------------------------------------------------------------------------------------
  propose_operation: {
    zh: '提议新操作',
    en: 'Propose operation',
    zhHint: '探索门之后，起草一个私有的操作草稿。',
    enHint: 'Drafts a private operation after exploring a gate.',
  },
  publish_operation: {
    zh: '发布操作',
    en: 'Publish operation',
    zhHint: '发布一个操作草稿，使它可以被调用。',
    enHint: 'Publishes an operation draft so it can be called.',
  },
  deprecate_operation: {
    zh: '弃用操作',
    en: 'Deprecate operation',
    zhHint: '弃用一个已发布的操作。',
    enHint: 'Deprecates a published operation.',
  },
  discard_operation_draft: {
    zh: '丢弃操作草稿',
    en: 'Discard operation draft',
    zhHint: '把不再发布的操作草稿移出目录；记录保留在审计里。',
    enHint:
      'Takes an operation draft that will not be published out of the catalog; the record stays in the audit log.',
  },
  update_operation_description: {
    zh: '修改操作说明',
    en: 'Edit operation description',
    zhHint: '直接修改操作的说明文字，不改治理字段。',
    enHint: "Edits an operation's description in place; governance is unchanged.",
  },
  propose_skill: {
    zh: '提议 Skill 草稿',
    en: 'Propose skill',
    zhHint: '起草私有 Skill，多在 Worker 运行成功后。',
    enHint: 'Drafts a private skill, usually after a successful Worker run.',
  },
  propose_procedure: {
    zh: '提议流程',
    en: 'Propose procedure',
    zhHint: '从一次成功的任务里提炼出流程草稿。',
    enHint: 'Distills a procedure draft from a successful task.',
  },
  publish_skill: {
    zh: '发布 Skill 草稿',
    en: 'Publish skill',
    zhHint:
      '发布你的 Skill 草稿；所有者可发布任何人的草稿。评测判为有回归或差于基线时，要逐条写下为什么仍然发布。',
    enHint:
      "Publishes your skill draft; the owner may publish anyone's. When an evaluation found it Regressed or Worse, each failure is acknowledged with a reason first.",
  },
  publish_procedure: {
    zh: '发布流程',
    en: 'Publish procedure',
    zhHint: '发布你的流程草稿；所有者可发布任何人的草稿。',
    enHint: "Publishes your procedure draft; the owner may publish anyone's.",
  },
  deprecate_skill: {
    zh: '弃用 Skill 版本',
    en: 'Deprecate skill',
    zhHint: '弃用一个已发布的 Skill 版本。',
    enHint: 'Deprecates a published skill.',
  },
  deprecate_procedure: {
    zh: '弃用流程',
    en: 'Deprecate procedure',
    zhHint: '弃用一个已发布的流程。',
    enHint: 'Deprecates a published procedure.',
  },
  list_skills: {
    zh: '查看 Skill 列表',
    en: 'List skills',
    zhHint: '列出已发布的 Skill 和你可见的草稿。',
    enHint: 'Lists published skills and the drafts you can see.',
  },
  get_skill: {
    zh: '读取 Skill 内容',
    en: 'Read skill',
    zhHint: '读取一个 Skill 最新版本的完整正文。',
    enHint: "Reads a skill's latest version in full.",
  },
  get_skill_stats: {
    zh: 'Skill 使用情况',
    en: 'Skill usage',
    zhHint: '统计一个 Skill 各版本的运行次数、Task 结果、达成率和失败分组。',
    enHint: "Counts a skill's runs, Task results, attainment and failure groups per version.",
  },
  get_skill_draft_verdicts: {
    zh: '我的草稿评测结论',
    en: 'My draft verdicts',
    zhHint: '列出你提议的 Skill 草稿的评测结论，只按 dev 用例判，不含通过数和用例内容。',
    enHint:
      'Lists the evaluation verdicts of the Skill drafts you proposed, judged on the dev cases only, without pass counts or case content.',
  },
  get_procedure_stats: {
    zh: '流程使用情况',
    en: 'Procedure usage',
    zhHint: '统计一个流程各版本生成的目标、达成率、自报按它做的对话轮和失败分组。',
    enHint:
      'Counts the goals each version of a procedure made, their attainment, the turns that said they followed it, and failure groups.',
  },
  list_procedures: {
    zh: '查看流程列表',
    en: 'List procedures',
    zhHint: '列出已发布的流程和你可见的草稿。',
    enHint: 'Lists published procedures and the drafts you can see.',
  },
  assert_fact: {
    zh: '断言事实',
    en: 'Assert fact',
    zhHint: '写入一条事实，须符合工作区的本体。',
    enHint: 'Writes a fact; it must fit the workspace ontology.',
  },
  supersede_fact: {
    zh: '取代事实',
    en: 'Supersede fact',
    zhHint: '用同一来源的新值取代一条事实。',
    enHint: 'Replaces a fact with a newer value from the same source.',
  },
  invalidate_fact: {
    zh: '作废事实',
    en: 'Invalidate fact',
    zhHint: '把一条事实标记为失效。',
    enHint: 'Marks a fact as no longer valid.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — epistemic (provenance, decisions, conflicts)
  // -----------------------------------------------------------------------------------------
  explain: {
    zh: '追溯来源',
    en: 'Explain origin',
    zhHint: '说明一条事实、决策或活动从何而来。',
    enHint: 'Shows where a fact, decision or activity came from.',
  },
  record_decision: {
    zh: '记录决策',
    en: 'Record decision',
    zhHint: '记录一项决策及其依据的事实。',
    enHint: 'Records a decision and the facts it rests on.',
  },
  query_decisions: {
    zh: '查询决策',
    en: 'Query decisions',
    zhHint: '按对象或时间查询已记录的决策。',
    enHint: 'Queries recorded decisions by object or time.',
  },
  find_precedents: {
    zh: '查找先例',
    en: 'Find precedents',
    zhHint: '查找同一对象或动作类型上的既往决策。',
    enHint: 'Finds earlier decisions on the same object or action type.',
  },
  causal_chain: {
    zh: '查看因果链',
    en: 'Causal chain',
    zhHint: '追溯导致一条事实或决策的来源链。',
    enHint: 'Traces the provenance chain behind a fact or decision.',
  },
  decision_impact: {
    zh: '查看决策影响',
    en: 'Decision impact',
    zhHint: '查看一项决策的下游影响。',
    enHint: "Shows a decision's downstream impact.",
  },
  list_conflicts: {
    zh: '查看冲突',
    en: 'List conflicts',
    zhHint: '列出你可见的事实冲突。',
    enHint: 'Lists the fact conflicts you can see.',
  },
  resolve_conflict: {
    zh: '解决冲突',
    en: 'Resolve conflict',
    zhHint: '保留其中一条事实，或把两条都作废。',
    enHint: 'Keeps one of the facts, or invalidates both.',
  },
  verify_fact: {
    zh: '验证事实',
    en: 'Verify fact',
    zhHint: '凭证据把一条事实标为已验证。',
    enHint: 'Marks a fact verified, backed by evidence.',
  },
  attest_fact: {
    zh: '人工确认事实',
    en: 'Attest fact',
    zhHint: '以你本人的名义为事实附上人工确认。',
    enHint: 'Attaches your own human confirmation to a fact.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — governance (approval, grants, policy, quotas)
  // -----------------------------------------------------------------------------------------
  request_action: {
    zh: '发起动作请求',
    en: 'Request action',
    zhHint: 'Worker 在门上执行写操作的唯一入口，生成动作请求。',
    enHint: "A Worker's only way to act on a gate; creates an action request.",
  },
  approve: {
    zh: '批准动作请求',
    en: 'Approve action',
    zhHint: '批准待审批的动作请求；高影响须写理由。',
    enHint: 'Approves a pending action request; high impact needs a reason.',
  },
  reject: {
    zh: '拒绝动作请求',
    en: 'Reject action',
    zhHint: '拒绝待审批的动作请求，可附理由。',
    enHint: 'Rejects a pending action request, optionally with a reason.',
  },
  list_pending: {
    zh: '查看待审批的动作',
    en: 'Pending approvals',
    zhHint: '列出等待你审批的动作请求。',
    enHint: 'Lists the action requests awaiting your approval.',
  },
  get_action: {
    zh: '查看动作请求',
    en: 'Read action request',
    zhHint: '读取一条你可见的动作请求。',
    enHint: 'Reads one action request you can see.',
  },
  list_action_requests: {
    zh: '查看审批历史',
    en: 'Approval history',
    zhHint: '列出各状态的动作请求，可按门或任务筛选。',
    enHint: 'Lists action requests in any status, filterable by gate or task.',
  },
  list_my_action_requests: {
    zh: '查看我发起的请求',
    en: 'My action requests',
    zhHint: '列出为你发起的动作请求：走到哪一步、在等谁批准、来自哪段对话。',
    enHint:
      'Lists the action requests made for you: where each stands, who it waits for, and the conversation it came from.',
  },
  set_auto_approved_action_kind: {
    zh: '设为总是允许',
    en: 'Always allow',
    zhHint: '此后自动批准这个门上的这一操作。',
    enHint: 'Auto-approves this operation on this gate from now on.',
  },
  grant_capability: {
    zh: '授予门的使用权',
    en: 'Grant gate access',
    zhHint: '授权某个成员使用一个门。',
    enHint: 'Grants a principal access to one gate.',
  },
  revoke_capability: {
    zh: '撤销授权',
    en: 'Revoke grant',
    zhHint: '撤销一条能力授权。',
    enHint: 'Revokes a capability grant.',
  },
  set_policy: {
    zh: '设置审批策略',
    en: 'Set approval policy',
    zhHint: '写入一条策略规则：哪些动作自动批准。',
    enHint: 'Writes a policy rule on which actions auto-approve.',
  },
  set_quota: {
    zh: '设置配额',
    en: 'Set quota',
    zhHint: '设置委派深度、并发、用量或每日成本上限。',
    enHint: 'Sets delegation depth, concurrency, usage or daily cost limits.',
  },
  issue_handle: {
    zh: '签发会话凭证',
    en: 'Issue session Handle',
    zhHint: '为外部交互式客户端签发受限的 Handle 凭证。',
    enHint: 'Issues a scoped Handle for an external interactive client.',
  },
  list_handles: {
    zh: '查看我的会话凭证',
    en: 'List my Handles',
    zhHint:
      '列出代表你的会话凭证（所有者还能看到服务账号的），含持有方式与到期时间，不含凭证本身。',
    enHint:
      'Lists the Handles acting for you (an owner also sees service accounts’), with how each is held and when it expires — never the token.',
  },
  revoke_handle: {
    zh: '撤销会话凭证',
    en: 'Revoke Handle',
    zhHint:
      '结束客户端持有的凭证所在的会话，会话下的凭证一起失效；平台为智能体持有的不能在这里撤销。',
    enHint:
      "Ends the session of a Handle a client holds, and every Handle under it; one the platform holds for an agent can't be revoked here.",
  },
  list_grants: {
    zh: '查看授权',
    en: 'List grants',
    zhHint: '列出能力授权，可按成员筛选。',
    enHint: 'Lists capability grants, optionally for one principal.',
  },
  list_policies: {
    zh: '查看审批策略',
    en: 'List policies',
    zhHint: '列出工作区的全部策略规则。',
    enHint: 'Lists every policy rule in the workspace.',
  },
  list_quotas: {
    zh: '查看配额',
    en: 'List quotas',
    zhHint: '列出工作区当前生效的配额。',
    enHint: "Lists the workspace's quotas in effect.",
  },
  get_llm_usage_daily: {
    zh: '查看工作区每天的模型用量',
    en: 'View daily model usage',
    zhHint: '按天查看工作区的模型调用与费用，可按成员或模型拆分。',
    enHint: "Shows the workspace's model calls and cost by day, split by member or model.",
  },
  list_capability_names: {
    zh: '查看能力名称',
    en: 'List capability names',
    zhHint: '列出 Worker 定义可以声明的能力名称。',
    enHint: 'Lists the capability names a Worker definition may declare.',
  },
  execution_readiness: {
    zh: '检查委派就绪',
    en: 'Check execution readiness',
    zhHint: '检查入口 agent 当前能否委派执行工作。',
    enHint: 'Checks whether the entry agent can delegate execution work now.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — task
  // -----------------------------------------------------------------------------------------
  get_entry_context: {
    zh: '读取当前情况',
    en: 'Read entry context',
    zhHint: '汇总待审批、任务进展和最近的事实。',
    enHint: 'Summarises pending approvals, task progress and recent facts.',
  },
  report_turn: {
    zh: '汇报本轮结果',
    en: 'Report turn',
    zhHint: '记录一轮对话的结果与决策。',
    enHint: "Records a finished turn's outcome and decisions.",
  },
  record_procedure_followed: {
    zh: '记录所循流程',
    en: 'Record procedure followed',
    zhHint: '记录这一轮正在遵循哪个已发布的流程。',
    enHint: 'Records which published procedure this turn follows.',
  },
  report_task_outcome: {
    zh: '汇报任务是否达成',
    en: 'Report task outcome',
    zhHint: '在流程的核验步骤报告委派的任务是否达成目标。',
    enHint: 'Reports whether a delegated task achieved its goal.',
  },
  invoke_worker: {
    zh: '委派 Worker 任务',
    en: 'Invoke Worker',
    zhHint: '按已发布的 Worker 定义创建任务并启动 Worker。',
    enHint: 'Creates a task from a published Worker definition and starts a Worker.',
  },
  get_task: {
    zh: '查看任务',
    en: 'Read task',
    zhHint: '读取一个任务及其 Worker 运行记录。',
    enHint: 'Reads one task and its Worker runs.',
  },
  get_task_tool_calls: {
    zh: '查看任务的工具调用',
    en: "Read a task's tool calls",
    zhHint: '列出任务的 Worker 调用过的工具和结果（存下时已遮蔽），只给能读这个任务的人。',
    enHint:
      "Lists the tools a task's Worker called and their results (redacted when stored), for people who can read the task.",
  },
  list_allowed_operations: {
    zh: '查看可调用操作',
    en: 'List allowed operations',
    zhHint: '列出当前凭证范围内可以调用的门操作。',
    enHint: "Lists the gate operations within the calling Handle's scope.",
  },
  report_task_result: {
    zh: '提交任务结果',
    en: 'Submit task result',
    zhHint: 'Worker 提交结果契约，任务随之完成。',
    enHint: 'A Worker posts its result contract and completes the task.',
  },
  report_tool_calls: {
    zh: '记录运行中的工具调用',
    en: "Record a Worker's tool calls",
    zhHint: 'Worker 报告这次运行里调用过的工具和结果，平台遮蔽后存下，只能写自己这次运行的。',
    enHint:
      'A Worker reports the tools it called in its run and their results; the platform redacts and keeps them, for its own run only.',
  },
  list_tasks: {
    zh: '查看我的任务',
    en: 'List my tasks',
    zhHint: '列出你自己的任务，最新的在前。',
    enHint: 'Lists your own tasks, newest first.',
  },
  cancel_task: {
    zh: '取消任务',
    en: 'Cancel task',
    zhHint: '请求取消一个正在运行的任务。',
    enHint: 'Requests cancellation of a running task.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — goals (S11 GO5a reads, GO5b a person's operations, GO5c proposing one)
  // -----------------------------------------------------------------------------------------
  get_goal: {
    zh: '查看目标',
    en: 'Read goal',
    zhHint: '读取一个目标：计划、每一步的进展与尝试、验收结果，以及预算用了多少。',
    enHint:
      "Reads one goal: its plan, each step's progress and attempts, its acceptance results, and how much of its budget it has used.",
  },
  list_goals: {
    zh: '查看目标列表',
    en: 'List goals',
    zhHint: '列出目标，最新的在前：工作区所有者看到全部，其他人只看到自己发起的。',
    enHint:
      'Lists goals, newest first: the workspace owner sees every goal, anyone else only their own.',
  },
  get_goal_cost_stats: {
    zh: '目标费用统计',
    en: 'Goal costs',
    zhHint: '统计一段时间里结束的目标在模型上花了多少，按模型分开；只有所有者看得到。',
    enHint:
      'Adds up what the goals that ended in a period spent on models, by model. Only the owner sees it.',
  },
  get_goal_cost: {
    zh: '查看一个目标的模型费用',
    en: "View a goal's model cost",
    zhHint: '列出一个目标在每个模型上的调用、token 与费用；只有所有者看得到。',
    enHint:
      'Lists what one goal spent on each model: calls, tokens and cost. Only the owner sees it.',
  },
  get_goal_stats: {
    zh: '目标成效',
    en: 'Goal results',
    zhHint:
      '统计目标怎么结束、人介入了几次、有多少事后被标为没达成，以及检查、审批用时和直接委派；只给数字。',
    enHint:
      'Counts how goals ended, how often people stepped in and how many were marked as not achieved afterwards, with checks, approval times and direct delegations. Numbers only.',
  },
  get_goal_revision: {
    zh: '查看目标计划版本',
    en: 'Read goal plan revision',
    zhHint: '读取目标计划的某一个版本：当时的计划、谁改的、为什么改。',
    enHint: "Reads one revision of a goal's plan: the plan as it stood, who made it and why.",
  },
  find_goal_precedents: {
    zh: '查找同类目标的先例',
    en: 'Find goal precedents',
    zhHint:
      '找出发起人自己以前做过、已有结果的同类目标，带当时的计划、结果和验收情况，供写新计划时参考。',
    enHint:
      "Finds the requester's own earlier goals of the same kind that ended with an outcome, with their plan, outcome and checks, to consult when writing a new plan.",
  },
  list_goal_unresolved_actions: {
    zh: '查看目标待核对的动作',
    en: 'List goal actions to check',
    zhHint: '列出目标里结果不明、还需要有人核对或决定的动作。',
    enHint:
      'Lists the actions of a goal whose outcome is unknown and that still need someone to check or decide.',
  },
  propose_goal: {
    zh: '提议目标',
    en: 'Propose goal',
    zhHint:
      '入口助手替你（或你自己）提议一个目标：说明要什么、分步计划和预算；你在控制台确认之前什么都不会执行。',
    enHint:
      'Your assistant (or you) proposes a goal: what is wanted, a step-by-step plan and a budget; nothing runs until you confirm it in the console.',
  },
  confirm_goal: {
    zh: '确认目标',
    en: 'Confirm goal',
    zhHint: '请求人确认提议的目标和计划；确认后目标开始执行，以请求人的权限花费预算、发起动作。',
    enHint:
      "The requester confirms a proposed goal and its plan; it then starts, spending its budget and acting with the requester's authority.",
  },
  reject_goal: {
    zh: '驳回目标',
    en: 'Reject goal',
    zhHint: '请求人或工作区所有者驳回还没确认的目标；它不会执行。',
    enHint:
      'The requester or the workspace owner turns down a goal not yet confirmed; it never runs.',
  },
  pause_goal: {
    zh: '暂停目标',
    en: 'Pause goal',
    zhHint:
      '请求人或工作区所有者暂停目标：不再开始新的步骤，已在跑的跑完。所有者暂停别人的目标会锁定它，请求人要等所有者解除锁定才能继续。',
    enHint:
      "The requester or the workspace owner pauses a goal: no new step starts, running ones finish. The owner pausing someone else's goal locks it until an owner lifts the lock.",
  },
  resume_goal: {
    zh: '继续目标',
    en: 'Resume goal',
    zhHint: '请求人继续暂停的目标，可逐个选择要重试的失败步骤；被所有者锁定时不能继续。',
    enHint:
      'The requester resumes a paused goal, choosing failed steps to retry one by one; not while the owner has locked it.',
  },
  cancel_goal: {
    zh: '取消目标',
    en: 'Cancel goal',
    zhHint: '请求人或工作区所有者取消目标：未结束的步骤取消，还没开始的动作撤回。',
    enHint:
      'The requester or the workspace owner cancels a goal: steps not yet ended are cancelled, actions not yet started are withdrawn.',
  },
  release_goal_hold: {
    zh: '解除目标锁定',
    en: 'Lift goal lock',
    zhHint: '工作区所有者解除对目标的锁定；目标仍是暂停状态，由请求人决定是否继续。',
    enHint:
      'The workspace owner lifts the lock on a goal; it stays paused for its requester to resume.',
  },
  revise_goal: {
    zh: '修订目标计划',
    en: 'Revise goal plan',
    zhHint:
      '请求人修订暂停中目标的计划：去掉的步骤不再执行，改动的步骤换成新的一版，新步骤加入；修订后仍暂停，等请求人继续。',
    enHint:
      'The requester revises the plan of a paused goal: dropped steps no longer run, changed steps get a new version, new ones are added; it stays paused until resumed.',
  },
  confirm_goal_acceptance: {
    zh: '确认目标达成',
    en: 'Confirm goal achieved',
    zhHint: '平台的验收检查都通过后，请求人确认目标达成。',
    enHint:
      "Once the platform's acceptance checks have passed, the requester confirms the goal is achieved.",
  },
  end_goal: {
    zh: '结束目标',
    en: 'End goal',
    zhHint:
      '请求人按自己的判断结束目标：未达成，或在暂停时认定达成（未通过的检查会记为「请求人判定通过」）。',
    enHint:
      'The requester ends a goal on their own word: not achieved, or achieved while paused (checks that did not pass are marked overridden).',
  },
  refute_goal: {
    zh: '把目标标为没达成',
    en: 'Mark goal as not achieved',
    zhHint:
      '目标达成之后，请求人把它标为没达成，写明原因：原来的结果不变，但它不再算作成功的先例。只有请求人本人能标。',
    enHint:
      'After a goal ended achieved, its requester marks it as not achieved after all, with the reason: the recorded outcome stays, but it no longer counts as a success to learn from. Only the requester may.',
  },
  withdraw_goal_refutation: {
    zh: '撤回目标的「没达成」标记',
    en: 'Withdraw not-achieved mark',
    zhHint: '请求人撤回自己把目标标为没达成的标记；标记留在记录里，目标又算作达成。',
    enHint:
      'The requester takes back their mark that a goal was not achieved: it stays on record, and the goal counts as achieved again.',
  },
  reconcile_goal_action: {
    zh: '核对目标动作',
    en: 'Check goal action',
    zhHint: '记录结果不明的动作是否已生效（请求人或工作区所有者），或由请求人决定重新执行它。',
    enHint:
      'Records whether an action whose outcome is unknown took effect (the requester or the workspace owner), or the requester decides to run it again.',
  },
  decide_plan_revision: {
    zh: '决定规划器的修订',
    en: 'Decide planner revision',
    zhHint:
      '目标的请求人接受或拒绝目标规划器为暂停中的目标提的修订；接受时可以同时让目标继续。只有请求人能决定。',
    enHint:
      'The goal’s requester accepts or rejects a revision the goal planner proposed for the paused goal, and may resume it on accepting. Only the requester decides.',
  },
  list_step_approvals: {
    zh: '查看检查点',
    en: 'List checkpoints',
    zhHint: '列出等你决定的检查点、你的目标里的检查点，或者你决定过的检查点。',
    enHint:
      'Lists the checkpoints waiting for your decision, those of your own goals, or those you decided.',
  },
  get_step_approval: {
    zh: '查看检查点详情',
    en: 'View checkpoint',
    zhHint: '看一个检查点问什么、谁写的、属于谁的目标、问谁、等到什么时候，以及上一次的结果。',
    enHint:
      'Shows what one checkpoint asks, who wrote it, whose goal it is, whom it asks and until when, and what came of asking before.',
  },
  decide_step_approval: {
    zh: '决定检查点',
    en: 'Decide checkpoint',
    zhHint:
      '对目标里的一个检查点回答同意或不同意：同意后，后面的步骤才开始；不同意要写理由，目标停下来交给请求人。它不批准任何动作，后面的动作照样各自审批。',
    enHint:
      'Answers one checkpoint of a goal: agree, and the steps after it start; disagree, with a reason, and the goal stops for its requester. It approves no action — each action after it is still approved on its own.',
  },
  approve_step_trial: {
    zh: '批准 Skill 试用',
    en: 'Approve draft Skill trial',
    zhHint:
      '目标的某一步用到还是草稿的 Skill 时，能发布这些草稿的人（提议人或工作区所有者）批准这一步试用一次：它的第一次尝试和重试都挂这些草稿版本；草稿一改，没用上的批准就失效。批准后目标不会自己继续。',
    enHint:
      'When a goal step uses Skills that are still drafts, someone who could publish them (their proposer or the workspace owner) approves one trial of the step: its first attempt and its retries mount those draft versions; a draft change voids an approval not used yet. The goal does not resume by itself.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — evaluation (S10 E3-1a: evaluation suites, people only)
  // -----------------------------------------------------------------------------------------
  list_eval_suites: {
    zh: '查看用例集',
    en: 'List evaluation suites',
    zhHint: '列出工作区的评测用例集：钉住的 Worker 版本、用例集版本、夹具门是否还和门一致。',
    enHint:
      'Lists the workspace’s evaluation suites: the Worker version each pins, its suite version, whether its fixture gates still match their gates.',
  },
  get_eval_suite: {
    zh: '查看用例集详情',
    en: 'Read evaluation suite',
    zhHint:
      '查看一个用例集：钉住的 Worker 版本、canary、夹具门冻结的操作，以及每个版本的变更记录。',
    enHint:
      'Reads one evaluation suite: its pinned Worker version, canary, the operations its fixture gates froze, and every version’s change.',
  },
  create_eval_suite: {
    zh: '新建用例集',
    en: 'Create evaluation suite',
    zhHint: '新建一个评测用例集，钉住一个已发布的 Worker 版本，从版本 1 开始。',
    enHint:
      'Creates an evaluation suite pinning a published Worker version, starting at version 1.',
  },
  repin_eval_suite: {
    zh: '用例集换版本',
    en: 'Repin evaluation suite',
    zhHint: '让用例集改钉同一个 Worker 的另一个已发布版本，用例集版本加 1。',
    enHint: 'Pins another published version of the same Worker; the suite moves one version on.',
  },
  add_eval_fixture_gate: {
    zh: '添加夹具门',
    en: 'Add fixture gate',
    zhHint: '把一个门的名字和已发布操作冻结进用例集，评测时由夹具作答，不调用这个门。',
    enHint:
      'Freezes a gate’s name and published operations into the suite; evaluation answers from fixtures and never calls the gate.',
  },
  sync_eval_fixture_gate: {
    zh: '同步夹具门',
    en: 'Sync fixture gate',
    zhHint: '门的已发布操作变了时，按门现在的定义重新冻结，用例集版本加 1。',
    enHint:
      'Freezes a fixture gate again from the gate’s published operations now; the suite moves one version on.',
  },
  remove_eval_fixture_gate: {
    zh: '移除夹具门',
    en: 'Remove fixture gate',
    zhHint: '带原因把夹具门移出用例集；之前的用例集版本仍保留它。',
    enHint:
      'Removes a fixture gate from the suite with a reason; earlier suite versions still hold it.',
  },
  get_eval_case: {
    zh: '查看用例',
    en: 'Read evaluation case',
    zhHint: '查看用例集里的一条用例：输入、夹具规则和断言，以及它是否已被编辑或退役。',
    enHint:
      'Reads one case of a suite: its input, fixture rules and assertions, and whether it was since edited or retired.',
  },
  add_eval_case: {
    zh: '添加用例',
    en: 'Add evaluation case',
    zhHint: '给用例集加一条用例，分区和 dev / holdout 在添加时定下，之后不能改；用例集版本加 1。',
    enHint:
      'Adds a case to a suite; its partition and dev / holdout split are fixed when added. The suite moves one version on.',
  },
  edit_eval_case: {
    zh: '编辑用例',
    en: 'Edit evaluation case',
    zhHint: '带原因改一条用例的内容：旧的一条退役，新的一条接替它，分区和 dev / holdout 不变。',
    enHint:
      'Changes a case’s content with a reason: the old row is retired and a new one replaces it, partition and split kept.',
  },
  retire_eval_case: {
    zh: '退役用例',
    en: 'Retire evaluation case',
    zhHint: '带原因把一条用例移出用例集；之前的用例集版本仍保留它。',
    enHint: 'Takes a case out of the suite with a reason; earlier suite versions still hold it.',
  },
  // S10 E3-2a: evaluation runs.
  start_eval_case_trial: {
    zh: '试跑用例',
    en: 'Try evaluation case',
    zhHint:
      '用钉住的 Worker 版本把一条用例跑一次：调用夹具门由用例的夹具规则作答，不调用真实系统，不能出网；跑完用断言判分，花费计入本月评测预算。',
    enHint:
      'Runs one case once with the pinned Worker version: fixture gate calls are answered by the case’s fixture rules, no real system is called and there is no network access; the assertions then judge it, and its cost counts against this month’s evaluation budget.',
  },
  get_eval_run: {
    zh: '查看评测运行',
    en: 'Read evaluation run',
    zhHint: '查看一次评测运行：每次试跑的判分、每条断言、每次夹具调用、Worker 的汇报和花费。',
    enHint:
      'Reads one evaluation run: each trial’s verdict, every assertion, every fixture call, the Worker’s report and the cost.',
  },
  list_eval_runs: {
    zh: '列出评测运行',
    en: 'List evaluation runs',
    zhHint: '列出用例集（或其中一条用例）最近的评测运行，每次的通过、未通过、出错数和花费。',
    enHint:
      'Lists a suite’s (or one case’s) latest evaluation runs, each with its passed, failed and errored counts and cost.',
  },
  get_eval_budget: {
    zh: '查看评测预算',
    en: 'Read evaluation budget',
    zhHint: '本月评测预算：已用、剩余和一次试跑的平均花费。',
    enHint: 'This month’s evaluation budget: spent, left, and what one trial costs on average.',
  },
  // S10 E3-2b: draft evaluations.
  start_draft_evaluation: {
    zh: '评测 Skill 草稿',
    en: 'Evaluate Skill draft',
    zhHint:
      '用一个用例集对比 Skill 草稿和它要替换的已发布版本：依次跑回归检查、机制检验、确认对比，每一阶段不过就停；不调用真实系统，花费计入本月评测预算。评测期间草稿不能发布、丢弃或拒绝。',
    enHint:
      'Compares a Skill draft with the published version it would replace on a suite: regression check, mechanism test, then confirmation, stopping at the first stage that fails. No real system is called, and the cost counts against this month’s evaluation budget. The draft cannot be published, discarded or rejected while it runs.',
  },
  get_draft_evaluation: {
    zh: '查看草稿评测',
    en: 'Read draft evaluation',
    zhHint: '查看一次草稿评测：每个阶段的进度、用例 × 两组的结果、结论和理由、运行环境。',
    enHint:
      'Reads one draft evaluation: each stage’s progress, the case × arm results, the verdict and why, and the environments it ran in.',
  },
  list_draft_evaluations: {
    zh: '列出草稿评测',
    en: 'List draft evaluations',
    zhHint: '列出最近的草稿评测：对比的是什么、进行到哪个阶段、结论和花费。',
    enHint: 'Lists recent draft evaluations: what each compares, its stage, verdict and cost.',
  },
  cancel_draft_evaluation: {
    zh: '取消草稿评测',
    en: 'Cancel draft evaluation',
    zhHint: '停止一次进行中的草稿评测：排队的试跑作废，正在跑的评测任务被终止，没有结论。',
    enHint:
      'Stops a running draft evaluation: queued trials are dropped and running evaluation tasks are terminated; it ends with no verdict.',
  },
  // S10 E3-3a: what a Skill draft's evaluations say to whoever publishes it.
  get_skill_publish_evidence: {
    zh: '查看发布审阅的评测证据',
    en: 'Get publish evidence',
    zhHint:
      '读一份 Skill 草稿的评测证据：评测正是这份内容的那几次的判定与数字、发布前要逐条确认的失败，和这个 Skill 以前没站住的草稿。',
    enHint:
      'Reads what the evaluations of exactly this Skill draft’s content found, the failures to acknowledge before publishing, and the family’s earlier drafts that did not hold up.',
  },
  // S10 E3-2c (legacy 514): the evaluation seal's pauses.
  list_eval_seal_holds: {
    zh: '查看评测防泄漏暂停',
    en: 'List evaluation seal pauses',
    zhHint: '列出评测防泄漏暂停了谁名下的智能体、因为几次拦截、何时，以及谁、为什么解除。',
    enHint:
      'Lists whose agents the evaluation seal paused, after how many refusals and when, and who released each and why.',
  },
  release_eval_seal_hold: {
    zh: '解除评测防泄漏暂停',
    en: 'Release an evaluation seal pause',
    zhHint: '工作区所有者写明理由后解除暂停：这些智能体恢复运行，拦截次数重新计算。',
    enHint:
      'The workspace owner releases a pause with a reason: those agents run again and the seal counts afresh.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — Worker definitions and drafts
  // -----------------------------------------------------------------------------------------
  propose_worker_definition: {
    zh: '提议 Worker 定义',
    en: 'Propose Worker definition',
    zhHint: '起草一个 Worker 定义的私有草稿版本。',
    enHint: 'Drafts a private Worker definition version.',
  },
  get_entry_template_status: {
    zh: '查看入口模板差异',
    en: 'Compare with the entry template',
    zhHint: '看当前生效的入口定义与这个平台版本自带的入口模板是否一致。',
    enHint:
      'Shows whether the entry definition in use matches the entry template this platform release ships.',
  },
  propose_entry_template_upgrade: {
    zh: '按入口模板生成草稿',
    en: 'Propose a draft from the entry template',
    zhHint: '按平台自带的入口模板生成入口定义的新版本草稿，由所有者发布后才生效。',
    enHint:
      'Drafts a new entry definition version from the platform’s entry template; it takes effect once the owner publishes it.',
  },
  publish_worker_definition: {
    zh: '发布 Worker 定义',
    en: 'Publish Worker definition',
    zhHint: '发布 Worker 定义草稿，发布后不可再改。',
    enHint: 'Publishes a Worker definition draft; it is immutable afterwards.',
  },
  deprecate_worker_definition: {
    zh: '弃用 Worker 定义',
    en: 'Deprecate Worker definition',
    zhHint: '弃用一个已发布的 Worker 定义版本。',
    enHint: 'Deprecates a published Worker definition version.',
  },
  discard_draft: {
    zh: '丢弃草稿',
    en: 'Discard draft',
    zhHint: '丢弃你自己的一份私有草稿，不可恢复。',
    enHint: 'Discards one of your own private drafts for good.',
  },
  reject_draft: {
    zh: '拒绝待审草稿',
    en: 'Reject pending draft',
    zhHint: '拒绝别人提议的一份 Skill 或流程草稿并写明原因，草稿被删除，在用版本不变。',
    enHint:
      'Rejects someone else’s Skill or Procedure draft with a reason; the draft is deleted and the version in use stays.',
  },
  list_draft_rejections: {
    zh: '查看被拒绝的草稿',
    en: 'List rejected drafts',
    zhHint: '列出你提议（含你的 Worker 代你提议）后被拒绝的 Skill 和流程草稿，带拒绝原因。',
    enHint:
      'Lists the Skill and Procedure drafts you proposed (or your Workers proposed for you) that were rejected, with the reason.',
  },
  list_worker_definitions: {
    zh: '查看 Worker 定义',
    en: 'List Worker definitions',
    zhHint: '列出已发布的 Worker 定义，可含你的草稿。',
    enHint: 'Lists published Worker definitions, optionally with your drafts.',
  },
  get_worker_definition: {
    zh: '查看 Worker 版本',
    en: 'Read a Worker definition version',
    zhHint: '按版本读一个 Worker 定义：已发布或已停用的版本人人可读，草稿只有提议人能读。',
    enHint:
      'Reads one version of a Worker definition: a published or deprecated one for anyone, a draft for its proposer only.',
  },
  get_worker_definition_stats: {
    zh: 'Worker 使用情况',
    en: 'Worker usage',
    zhHint:
      '统计一个 Worker 各版本的运行次数、Task 结果、达成率和失败分组，按运行环境和按组合（原样或带某个步骤调整）分开列。',
    enHint:
      "Counts a Worker's runs, Task results, attainment and failure groups per version, by run environment and by combination (as defined, or with a step's adjustments).",
  },
  get_combination_candidates: {
    zh: '查看可沉淀的组合',
    en: 'See combinations worth keeping',
    zhHint:
      '列出一个 Worker 已发布版本带着某份步骤调整、近 90 天一直达成的组合，以及它们的证据；调整内容只给能看到那些目标的人。',
    enHint:
      "Lists the combinations of a Worker's published versions with one step's adjustments that kept being achieved over the last 90 days, with their evidence; what the adjustments say only for those who can see those goals.",
  },
  propose_definition_from_combination: {
    zh: '沉淀为定义',
    en: 'Keep as a definition',
    zhHint: '把一个可沉淀的组合写成一个新 Worker 的私有草稿，并记下它的来历；发布后全工作区可见。',
    enHint:
      'Writes a combination worth keeping as a new Worker’s private draft and records where it came from; once published, the whole workspace sees it.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — ingest
  // -----------------------------------------------------------------------------------------
  register_source: {
    zh: '登记来源',
    en: 'Register source',
    zhHint: '登记一个数据来源，如文档、数据库或接口。',
    enHint: 'Registers a data source such as a document, database or API.',
  },
  submit_observations: {
    zh: '提交观测数据',
    en: 'Submit observations',
    zhHint: '采集器批量提交一次观测，写入图谱。',
    enHint: 'A collector submits a batch of observations into the graph.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — audit
  // -----------------------------------------------------------------------------------------
  audit_query: {
    zh: '查询审计记录',
    en: 'Query audit log',
    zhHint: '按成员、动作或资源查询本工作区的审计。',
    enHint: "Queries this workspace's audit log by actor, action or resource.",
  },
  reconstruct: {
    zh: '重建变更历史',
    en: 'Reconstruct history',
    zhHint: '从审计记录重建某个实体的历史。',
    enHint: "Rebuilds an entity's history from the audit log.",
  },
  export_prov: {
    zh: '导出溯源图',
    en: 'Export provenance',
    zhHint: '导出以某个节点为根的溯源图。',
    enHint: 'Exports the provenance graph around one node.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — members
  // -----------------------------------------------------------------------------------------
  list_principals: {
    zh: '查看成员',
    en: 'List members',
    zhHint: '列出工作区里的全部成员和服务账号。',
    enHint: 'Lists every principal in the workspace.',
  },
  create_principal: {
    zh: '创建服务账号',
    en: 'Create service account',
    zhHint: '创建自动化用的服务账号及其 API key。',
    enHint: 'Creates a service account for automation, with its API key.',
  },
  add_member: {
    zh: '添加成员',
    en: 'Add member',
    zhHint: '把平台用户加入本工作区，或让被移出的人重新加入。',
    enHint: 'Adds a platform user to this workspace, or adds a removed member back.',
  },
  lookup_users: {
    zh: '查找可添加的用户',
    en: 'Look up users',
    zhHint: '按登录名或显示名查找可以加入本工作区的平台用户，只显示登录名和显示名。',
    enHint:
      'Finds platform users who can be added to this workspace, by login or display name — login and display name only.',
  },
  set_principal_role: {
    zh: '修改成员角色',
    en: 'Change member role',
    zhHint: '修改成员或服务账号在本工作区的角色。',
    enHint: "Changes a member's or service principal's role here.",
  },
  rotate_api_key: {
    // Legacy 369: not ending in English (the i18n guard's rule) without the mixed 「API key 轮换」.
    zh: '轮换 API 密钥',
    en: 'Rotate API key',
    zhHint: '为服务账号换新 API key，旧 key 立即失效。',
    enHint: "Rotates a service principal's key; the old one stops working at once.",
  },
  disable_principal: {
    zh: '移出成员或停用服务账号',
    en: 'Remove member or disable service account',
    zhHint: '把一个人移出本工作区，或停用一个服务账号；会话、密钥和凭证立即失效。',
    enHint:
      'Removes a person from this workspace, or disables a service account; sessions, keys and Handles stop working at once.',
  },
  get_workspace: {
    zh: '查看工作区信息',
    en: 'Read workspace',
    zhHint: '读取当前工作区的标识、统计和你的角色。',
    enHint: "Reads the workspace's identity, counts and your role.",
  },
  resolve_refs: {
    zh: '解析引用名称',
    en: 'Resolve references',
    zhHint: '把一批 ID 解析成可读的名称。',
    enHint: 'Resolves a batch of ids to readable names.',
  },
  list_models: {
    zh: '查看模型清单',
    en: 'List models',
    zhHint: '列出可以使用的模型白名单。',
    enHint: 'Lists the models on the allow-list.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — agent profile and policy
  // -----------------------------------------------------------------------------------------
  get_agent_profile: {
    zh: '查看智能体设置',
    en: 'Read agent profile',
    zhHint: '读取成员的智能体设置及实际生效的值。',
    enHint: "Reads a member's agent profile and its effective values.",
  },
  set_agent_profile: {
    zh: '修改智能体设置',
    en: 'Update agent profile',
    zhHint: '调整成员的智能体设置，只能收窄不能放宽。',
    enHint: "Updates a member's agent profile; it can only narrow access.",
  },
  get_agent_policy: {
    zh: '查看工作区策略',
    en: 'Read agent policy',
    zhHint: '读取工作区对所有智能体的统一策略。',
    enHint: "Reads the workspace's policy for every agent.",
  },
  set_agent_policy: {
    zh: '修改工作区策略',
    en: 'Update agent policy',
    zhHint: '修改工作区的智能体策略，仅所有者可改。',
    enHint: "Updates the workspace's agent policy; owner only.",
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — platform (administrator)
  // -----------------------------------------------------------------------------------------
  platform_overview: {
    zh: '查看平台概览',
    en: 'Platform overview',
    zhHint: '一次读取平台版本、规模、健康与待办。',
    enHint: "Reads the platform's version, size, health and backlog at once.",
  },
  list_users: {
    zh: '查看用户',
    en: 'List users',
    zhHint: '列出平台用户及其所属工作区。',
    enHint: 'Lists platform users and their memberships.',
  },
  create_user: {
    zh: '创建用户',
    en: 'Create user',
    zhHint: '创建平台用户，并给出一次性的临时密码。',
    enHint: 'Creates a platform user with a one-time temporary password.',
  },
  update_user: {
    zh: '修改用户',
    en: 'Update user',
    zhHint: '修改用户的显示名或平台角色。',
    enHint: "Changes a user's display name or platform role.",
  },
  set_user_status: {
    zh: '停用或启用用户',
    en: 'Disable or enable user',
    zhHint: '停用会立即吊销该用户的全部会话与凭证。',
    enHint: "Disabling revokes all of the user's sessions and credentials at once.",
  },
  reset_user_password: {
    zh: '重置用户密码',
    en: 'Reset user password',
    zhHint: '设置临时密码，并吊销该用户的全部凭证。',
    enHint: "Sets a temporary password and revokes all of the user's credentials.",
  },
  list_user_memberships: {
    zh: '查看用户所属工作区',
    en: 'List user memberships',
    zhHint: '列出一个用户在各工作区的成员身份。',
    enHint: "Lists one user's memberships across workspaces.",
  },
  add_membership: {
    zh: '把用户加入工作区',
    en: 'Add to workspace',
    zhHint: '以指定角色把用户加入一个工作区。',
    enHint: 'Adds a user to a workspace with a role.',
  },
  set_membership_role: {
    zh: '修改工作区角色',
    en: 'Change workspace role',
    zhHint: '修改用户在某个工作区的角色，立即生效。',
    enHint: "Changes a user's role in one workspace, effective at once.",
  },
  remove_membership: {
    zh: '移出工作区',
    en: 'Remove from workspace',
    zhHint: '把用户移出工作区，并吊销其会话与凭证。',
    enHint: 'Removes a user from a workspace and revokes their sessions.',
  },
  merge_user: {
    zh: '合并用户',
    en: 'Merge users',
    zhHint: '把待激活的用户并入一个已有账号。',
    enHint: 'Folds a user awaiting activation into an existing account.',
  },
  set_user_budget: {
    zh: '设置用户额度',
    en: 'Set user budget',
    zhHint: '设置用户每日调用次数与每月用量预算。',
    enHint: "Sets a user's daily call limit and monthly token budget.",
  },
  get_platform_settings: {
    zh: '查看平台设置',
    en: 'Read platform settings',
    zhHint: '读取平台设置。',
    enHint: 'Reads the platform settings.',
  },
  update_platform_settings: {
    zh: '修改平台设置',
    en: 'Update platform settings',
    zhHint: '部分更新平台设置，旧版本保留可回滚。',
    enHint: 'Partially updates platform settings; the previous version is kept.',
  },
  set_platform_default_model: {
    zh: '设置默认模型',
    en: 'Set default model',
    zhHint: '设置新建工作区默认使用的入口模型。',
    enHint: 'Sets the entry model new workspaces use by default.',
  },
  platform_audit_query: {
    zh: '查询平台审计',
    en: 'Query platform audit',
    zhHint: '查询平台层面的变更记录，最新的在前。',
    enHint: 'Queries who changed what on the platform, newest first.',
  },
  list_workspaces: {
    zh: '查看工作区',
    en: 'List workspaces',
    zhHint: '列出全部工作区及其状态、模型与所有者。',
    enHint: 'Lists every workspace with its status, models and owners.',
  },
  list_platform_models: {
    zh: '列出平台模型',
    en: 'List platform models',
    zhHint: '读取模型代理的模型目录，供管理员配置。',
    enHint: "Reads the model proxy's catalog for administrators.",
  },
  create_workspace: {
    zh: '创建工作区',
    en: 'Create workspace',
    zhHint: '新建一个隔离的工作区，并指定首个所有者。',
    enHint: 'Creates an isolated workspace with its first owner.',
  },
  update_workspace: {
    zh: '修改工作区',
    en: 'Update workspace',
    zhHint: '修改工作区的名称、入口模型或本体强制方式。',
    enHint: "Changes a workspace's name, entry model or ontology enforcement.",
  },
  set_workspace_status: {
    zh: '停用或启用工作区',
    en: 'Disable or enable workspace',
    zhHint: '停用会吊销其中全部会话，并对登录隐藏。',
    enHint: 'Disabling revokes every session in it and hides it from login.',
  },
  set_allowed_models: {
    zh: '设置可选模型',
    en: 'Set allowed models',
    zhHint: '设置工作区成员可以选择的模型。',
    enHint: "Sets the models a workspace's members may pick.",
  },
  purge_workspace: {
    zh: '彻底清除工作区',
    en: 'Purge workspace',
    zhHint: '删除已停用工作区的全部数据，不可恢复。',
    enHint: "Deletes all of a disabled workspace's data; cannot be undone.",
  },
  purge_user: {
    zh: '清除待激活用户',
    en: 'Purge pending users',
    zhHint: '删除已经没有任何成员身份的待激活用户。',
    enHint: 'Deletes users awaiting activation that hold no membership.',
  },
  list_connectors: {
    zh: '查看接入包',
    en: 'List connectors',
    zhHint: '列出接入包目录及各自的模式。',
    enHint: 'Lists the connector catalog and each mode.',
  },
  set_connector_mode: {
    zh: '设置接入包模式',
    en: 'Set connector mode',
    zhHint: '设置接入包的模式，以及禁止运行的操作。',
    enHint: "Sets a connector's mode and the operations it may never run.",
  },
  list_connector_presets: {
    zh: '查看接入预设',
    en: 'List connector presets',
    zhHint: '列出平台自带的系统接入模板，按模板新建门实例时只需填地址。',
    enHint:
      'Lists the system templates this platform ships; creating an instance from one takes only its address.',
  },
  list_gate_instances: {
    zh: '查看门实例',
    en: 'List gate instances',
    zhHint: '列出已公告的门实例及其状态。',
    enHint: 'Lists the announced gate instances and their status.',
  },
  get_gate_instance: {
    zh: '查看门实例详情',
    en: 'Read gate instance',
    zhHint: '读取一个门实例及其公告的操作。',
    enHint: 'Reads one gate instance with its announced operations.',
  },
  update_gate_instance: {
    zh: '修改门实例',
    en: 'Update gate instance',
    zhHint: '为门实例改名、启用或停用，标记为已审核，或设置它可以改动哪些目标。',
    enHint:
      'Renames, enables or disables a gate instance, marks it vetted, or sets which targets it may change.',
  },
  confirm_gate_manifest: {
    zh: '确认门清单',
    en: 'Confirm gate manifest',
    zhHint: '采用门实例待确认的新清单作为生效清单。',
    enHint: "Adopts a gate instance's pending manifest as the one in effect.",
  },
  create_gate_instance: {
    zh: '新建门宿主实例',
    en: 'Create gate instance',
    zhHint: '新建一个由门宿主托管的通用门实例。',
    enHint: 'Creates a generic gate instance served by the gate host.',
  },
  delete_gate_instance: {
    zh: '删除门实例',
    en: 'Delete gate instance',
    zhHint: '删除没有工作区启用的门宿主实例。',
    enHint: 'Removes a gate-host instance no workspace has enabled.',
  },
  issue_gate_host_token: {
    zh: '签发共享凭证令牌',
    en: 'Issue gate host token',
    zhHint: '签发5分钟令牌，用于向门宿主录入共享凭证。',
    enHint: 'A 5-minute token to post a shared credential to the gate host.',
  },
  test_gate_instance: {
    zh: '测试门实例',
    en: 'Test gate instance',
    zhHint: '探测门实例的健康状态并刷新操作描述。',
    enHint: "Probes a gate instance's health and asks for its operations.",
  },
  list_external_runtimes: {
    zh: '查看外部运行时',
    en: 'List external runtimes',
    zhHint: '列出各工作区里外部运行时的会话。',
    enHint: 'Lists external runtime sessions across workspaces.',
  },
  revoke_external_runtime: {
    zh: '吊销外部运行时',
    en: 'Revoke external runtime',
    zhHint: '立即吊销一个外部运行时的会话及其凭证。',
    enHint: "Revokes an external runtime's session and its Handles at once.",
  },
  list_self_connections: {
    zh: '查看自己接入的门',
    en: 'List self-connected gates',
    zhHint: '列出各工作区自己接入的门，以及哪些被平台暂停了。',
    enHint:
      'Lists the gates workspaces connected themselves, and which ones the platform suspended.',
  },
  suspend_self_connection: {
    zh: '暂停自己接入的门',
    en: 'Suspend self-connected gate',
    zhHint: '平台切断一个工作区自己接入的门：它的全部 Operation 从下一次调用起被拒绝。',
    enHint:
      'Cuts off a gate a workspace connected itself: every Operation of it is refused from the next call.',
  },
  resume_self_connection: {
    zh: '恢复自己接入的门',
    en: 'Resume self-connected gate',
    zhHint: '撤销平台对一个自己接入的门的暂停，它已发布的 Operation 恢复可调用。',
    enHint:
      "Lifts the platform's suspension of a self-connected gate; its published Operations run again.",
  },
  list_gate_address_changes: {
    zh: '查看门地址申请',
    en: 'List gate address changes',
    zhHint: '列出各工作区更换自己接入的门地址的申请（待审批的和已结束的），以及会跟着门走的授权。',
    enHint:
      'Lists workspaces’ proposals to move their self-connected gates, awaiting a decision or ended, with what follows each gate.',
  },
  approve_gate_address_change: {
    zh: '批准更换门地址',
    en: 'Approve gate address change',
    zhHint: '再读一次新主机的接口清单，和申请时一致才把门和它的连接换到新地址。',
    enHint:
      'Reads the new host’s manifest again and, if it is the one proposed, moves the gate and its connection there.',
  },
  reject_gate_address_change: {
    zh: '驳回更换门地址',
    en: 'Reject gate address change',
    zhHint: '驳回申请，门留在原地址；申请用过的连接密钥作废。',
    enHint:
      'Rejects the proposal; the gate stays where it is and the proposal’s secret is used up.',
  },
  issue_llm_admin_token: {
    zh: '签发模型管理令牌',
    en: 'Issue LLM admin token',
    zhHint: '签发5分钟令牌，用于管理模型供应商。',
    enHint: 'A 5-minute token for managing model providers.',
  },
  extra_packs_status: {
    zh: '查看附加能力包',
    en: 'Extra packs',
    zhHint: '列出本部署附加的能力包，以及没读进来的包和原因。',
    enHint: 'Lists the packs this deployment adds, and those left out with the reason.',
  },
  export_admin_proposal_pack: {
    zh: '把管理员提案导出成能力包',
    en: 'Export admin proposal as pack',
    zhHint:
      '把一份已应用、验证通过的管理员提案工作区部分导出成能力包的文件（本体、Skill、Worker；Operation 改动不带）。放进主机的附加能力包目录后，别的工作区就能安装。',
    enHint:
      "Exports an applied, verified workspace part of an admin proposal as a pack's files (ontology, Skills, Workers; not Operation changes). Put in the host's extra packs directory, other workspaces can install it.",
  },
  platform_draft_residue: {
    zh: '查看草稿残留',
    en: 'Draft residue',
    zhHint: '按类型统计各工作区的草稿数量。',
    enHint: 'Counts drafts across workspaces by kind.',
  },
  runtime_inventory: {
    zh: '查看运行时清单',
    en: 'Runtime inventory',
    zhHint: '列出活动镜像和各工作区的入口容器。',
    enHint: 'Lists the active image and every resident entry container.',
  },
  list_runtime_images: {
    zh: '查看运行时镜像',
    en: 'List runtime images',
    zhHint: '列出平台可用的运行时镜像。',
    enHint: 'Lists the runtime images the platform knows about.',
  },
  set_active_runtime_image: {
    zh: '切换活动镜像',
    en: 'Set active image',
    zhHint: '设定活动运行时镜像，容器下次启动时生效。',
    enHint: 'Sets the active runtime image; containers pick it up on next start.',
  },
  rollback_runtime_image: {
    zh: '回滚运行时镜像',
    en: 'Roll back runtime image',
    zhHint: '把活动镜像切回上一个不同的版本。',
    enHint: 'Switches the active image back to the previous different one.',
  },
  roll_entry_containers: {
    zh: '重建入口容器',
    en: 'Roll entry containers',
    zhHint: '停止需要重建且空闲的入口容器。',
    enHint: 'Stops idle entry containers that need a rebuild.',
  },
  pi_drift: {
    zh: '检查 pi 版本偏差',
    en: 'Check pi drift',
    zhHint: '比较预期的 pi 版本与活动镜像里的版本。',
    enHint: 'Compares the expected pi version with the active image.',
  },
  platform_updates: {
    zh: '检查平台更新',
    en: 'Check for updates',
    zhHint: '查看比当前部署更新的平台版本与升级步骤。',
    enHint: 'Shows newer platform releases and how to upgrade.',
  },
  // S11 AA2: what an admin agent reads of the platform — it alone calls these, so the console shows
  // them only in audit rows (the workspace's, and the platform's own record of the read).
  platform_state_gates: {
    zh: '管理员智能体查看平台门',
    en: 'Admin agent reads platform gates',
    zhHint: '管理员智能体查看平台门实例的状态与健康，不含地址与凭证。',
    enHint:
      "An admin agent reads the platform's gate instances and their health, without addresses or credentials.",
  },
  platform_state_connectors: {
    zh: '管理员智能体查看接入包',
    en: 'Admin agent reads connectors',
    zhHint: '管理员智能体查看接入包目录、模式与计数，不含工作区名字。',
    enHint:
      'An admin agent reads the connector catalog, modes and counts, without workspace names.',
  },
  platform_state_audit: {
    zh: '管理员智能体查看平台变更',
    en: 'Admin agent reads platform changes',
    zhHint: '管理员智能体查看平台近期变更的动作与时间，不含参数与账号。',
    enHint:
      "An admin agent reads the platform's recent changes by action and time, without params or logins.",
  },
  platform_state_runtime: {
    zh: '管理员智能体查看运行层',
    en: 'Admin agent reads the runtime layer',
    zhHint: '管理员智能体查看运行镜像的摘要与版本、入口容器计数和服务状态，不含镜像标签与地址。',
    enHint:
      'An admin agent reads runtime image digests and versions, entry container counts and service status, without image tags or addresses.',
  },
  platform_state_updates: {
    zh: '管理员智能体查看版本提醒',
    en: 'Admin agent reads update reminders',
    zhHint: '管理员智能体查看可用的新版本、迁移数和 pi 兼容情况，不含链接与主机命令。',
    enHint:
      'An admin agent reads newer releases, their migrations and pi compatibility, without links or host commands.',
  },
  platform_state_invariants: {
    zh: '管理员智能体查看一致性',
    en: 'Admin agent reads platform consistency checks',
    zhHint: '管理员智能体查看内核最近一次一致性检查（不变量检查）各项的违规数，不含违规记录本身。',
    enHint:
      "An admin agent reads the kernel's latest consistency (invariant) check's violation counts, without the violating records.",
  },
  // S11 AA3b: the admin proposals an admin agent makes for people to apply. The agent's own calls
  // show only in audit rows; a platform administrator reads and withdraws proposals on the platform.
  propose_admin_proposal: {
    zh: '管理员智能体提交提案',
    en: 'Admin agent makes an admin proposal',
    zhHint:
      '管理员智能体在试验工作区提交管理员提案：每个工作区部分发给一个工作区，由其所有者决定是否应用；平台部分（新建门宿主实例）由平台管理员决定。提交提案本身什么也不改动。',
    enHint:
      'An admin agent makes an admin proposal from its trial workspace: each workspace part goes to one workspace, whose owner decides whether to apply it; a platform part (new gate-host instances) is decided by a platform administrator. Making a proposal changes nothing.',
  },
  agent_list_admin_proposals: {
    zh: '管理员智能体查看提案',
    en: 'Admin agent lists admin proposals',
    zhHint: '管理员智能体查看自己在这个试验工作区提交的管理员提案及各部分的状态。',
    enHint:
      'An admin agent lists the admin proposals it made in this trial workspace and the status of their parts.',
  },
  agent_get_admin_proposal: {
    zh: '管理员智能体查看一个提案',
    en: 'Admin agent reads an admin proposal',
    zhHint:
      '管理员智能体查看自己提交的一个管理员提案：各部分的内容和状态。拒绝时写的理由它看不到，只知道被拒绝了。',
    enHint:
      "An admin agent reads one admin proposal it made: each part's items and status. It learns that a part was rejected, not the reason given.",
  },
  agent_withdraw_admin_proposal: {
    zh: '管理员智能体撤回提案',
    en: 'Admin agent withdraws an admin proposal',
    zhHint:
      '管理员智能体撤回自己提交的管理员提案，尚未决定的部分不再能被应用；已应用的部分不受影响。',
    enHint:
      'An admin agent withdraws an admin proposal it made; parts not yet decided can no longer be applied, applied ones stay.',
  },
  // S11 AA4c-1 (the AA4c plan's D1, D3, D6, D7): the 「管理员智能体」 page's reads and changes, and
  // the one read the agent has of the workspaces it may propose to.
  get_admin_agent_status: {
    zh: '查看管理员智能体',
    en: 'Read the admin agent',
    zhHint:
      '查看平台是否开启了管理员智能体，以及本人所在的每个试验工作区里：能否使用、可以向哪些工作区提议、在用的会话。',
    enHint:
      'Shows whether the platform has the admin agent on and, for each trial workspace you are in, whether it may start there, the workspaces it may propose to, and its open session.',
  },
  set_admin_agent_targets: {
    zh: '设置管理员智能体目标',
    en: 'Choose admin agent targets',
    zhHint:
      '选择管理员智能体可以向哪些工作区提议，整组替换。同一试验工作区里本人的所有管理员对话共用这一组；已有的提案保留提议时的目标。',
    enHint:
      'Chooses the workspaces the admin agent may propose to, replacing the list before. Every admin agent chat of yours in that trial workspace shares it; earlier proposals keep the targets they were made with.',
  },
  stop_admin_agent: {
    zh: '停止管理员智能体',
    en: 'Stop the admin agent',
    zhHint:
      '停止本人的管理员智能体：吊销它的会话和 Handle，停掉正在跑的一轮。对话保留，下一条消息会开新会话。',
    enHint:
      'Stops your admin agent: its sessions and Handles are revoked and its running turns stopped. Its chats stay; the next message starts a new session.',
  },
  agent_list_proposal_targets: {
    zh: '管理员智能体查看目标',
    en: 'Admin agent reads its proposal targets',
    zhHint: '管理员智能体查看它的管理员允许它提议的工作区，只有工作区 ID，看不到别的内容。',
    enHint: 'An admin agent reads the workspaces its administrator lets it propose to, by id only.',
  },
  agent_list_packs: {
    zh: '管理员智能体查看能力包',
    en: 'Admin agent lists capability packs',
    zhHint:
      '管理员智能体查看本部署的能力包，以及它所在试验工作区装了哪些；看不到别的工作区装没装，也不能安装。',
    enHint:
      'An admin agent reads the deployment’s capability packs and which its trial workspace has installed — never another workspace’s, and it cannot install one.',
  },
  propose_pack_install: {
    zh: '智能体提议安装能力包',
    en: 'Admin agent proposes a pack install',
    zhHint:
      '管理员智能体向它的目标工作区提议安装一个能力包的最新版本；由工作区所有者在「管理员提案」里审阅后安装或拒绝，它自己不能安装。',
    enHint:
      'An admin agent proposes that its target workspaces install the latest version of a pack; each workspace owner reviews it under Admin proposals and installs or rejects it — the agent never installs one.',
  },
  list_admin_proposals: {
    zh: '查看管理员提案',
    en: 'List admin proposals',
    zhHint: '查看管理员智能体从试验工作区提交的全部管理员提案及各部分的状态。',
    enHint:
      'Lists every admin proposal admin agents made from trial workspaces, with the status of their parts.',
  },
  get_admin_proposal: {
    zh: '查看管理员提案详情',
    en: 'Read an admin proposal',
    zhHint: '查看一个管理员提案的说明、各部分的内容、状态和理由，包括拒绝时写的理由。',
    enHint:
      "Shows one admin proposal's description, each part's items, status and reason, including the reason a part was rejected.",
  },
  withdraw_admin_proposal: {
    zh: '撤回管理员提案',
    en: 'Withdraw an admin proposal',
    zhHint: '撤回一个管理员提案：尚未决定的部分改为已撤回，不再能被应用；已应用的部分不受影响。',
    enHint:
      'Withdraws an admin proposal: parts not yet decided become withdrawn and can no longer be applied; applied ones stay.',
  },
  list_admin_proposal_segments: {
    zh: '查看发来的管理员提案',
    en: 'List admin proposals sent here',
    zhHint: '查看平台管理员的智能体发给本工作区的管理员提案：提议了什么、状态、由谁决定。',
    enHint:
      "Lists the admin proposals a platform administrator's agent sent to this workspace: what each proposes, its status and who decided it.",
  },
  get_admin_proposal_segment_counts: {
    zh: '查看待确认的管理员提案数',
    en: 'Count admin proposals awaiting a decision',
    zhHint:
      '数一数发给本工作区、还在等所有者决定的管理员提案；控制台的角标和「审批中心」里的提示读它。',
    enHint:
      "Counts the admin proposals sent to this workspace that still await its owner's decision; the console's badge and the note under Approvals read it.",
  },
  preview_admin_proposal_segment: {
    zh: '预览管理员提案',
    en: 'Preview an admin proposal',
    zhHint:
      '把发来的管理员提案对应到本工作区的对象并试算一遍，看会改什么、是否扩大权限、有无疑似凭证；不写入任何东西。提案带平台部分时，平台管理员应用它之前只能查看，不能应用。',
    enHint:
      "Maps an admin proposal sent here onto this workspace's own objects and dry-runs it: what it would change, whether it widens authority, any suspected credentials. Writes nothing. When the proposal has a platform part, this can be read but not applied until a platform administrator applies that part.",
  },
  apply_admin_proposal_segment: {
    zh: '应用管理员提案',
    en: 'Apply an admin proposal',
    zhHint:
      '在本工作区应用发来的管理员提案，记成一条安装记录，可从那里撤销；发布的版本记为智能体起草、由你发布。提案带平台部分时，要等平台管理员先应用它。',
    enHint:
      'Applies an admin proposal sent here as one install record, which can be rolled back from there; each version it publishes is recorded as drafted by an agent and published by you. When the proposal has a platform part, a platform administrator applies that part first.',
  },
  reject_admin_proposal_segment: {
    zh: '拒绝管理员提案',
    en: 'Reject an admin proposal',
    zhHint:
      '拒绝发来的管理员提案并写明理由；理由只有本工作区和平台管理员能看到，提议的智能体只知道被拒绝了。',
    enHint:
      "Rejects an admin proposal sent here, with your reason; only this workspace and the platform's administrators see the reason — the agent that proposed it learns only that it was rejected.",
  },
  // S11 AA3c-1: an admin proposal's platform part, decided by a platform administrator, and the
  // platform change record its apply leaves.
  preview_platform_segment: {
    zh: '预览管理员提案的平台部分',
    en: "Preview an admin proposal's platform part",
    zhHint:
      '试算管理员提案的平台部分：会新建哪些门宿主实例、用哪个接入包、是否新建接入包、之后还要做什么；不写入任何东西。',
    enHint:
      "Dry-runs an admin proposal's platform part: the gate-host instances it would create, the connector each joins, whether that connector is new, and what is left to do afterwards. Writes nothing.",
  },
  apply_platform_segment: {
    zh: '应用管理员提案的平台部分',
    en: "Apply an admin proposal's platform part",
    zhHint:
      '按试算结果新建门宿主实例（未启用），记成一条平台变更记录，可从那里撤销；之后提案的各工作区部分才能由所有者应用。',
    enHint:
      "Creates the gate-host instances as dry-run (discovered, not enabled yet) and records them as one platform change record, which can be rolled back from there; only then can each workspace's owner apply their part.",
  },
  reject_platform_segment: {
    zh: '拒绝管理员提案的平台部分',
    en: "Reject an admin proposal's platform part",
    zhHint: '拒绝管理员提案的平台部分并写明理由；提案里还没决定的工作区部分随之撤回。',
    enHint:
      "Rejects an admin proposal's platform part, with a reason; the proposal's workspace parts not yet decided are withdrawn with it.",
  },
  list_platform_change_segments: {
    zh: '查看平台变更记录',
    en: 'List platform change records',
    zhHint:
      '列出应用管理员提案平台部分留下的记录，最新的在前：来自哪份提案、谁的智能体提出、谁应用、谁撤销。',
    enHint:
      "Lists the records applying admin proposals' platform parts left, newest first: the proposal each came from, whose agent proposed it, who applied it and who rolled it back.",
  },
  get_platform_change_segment: {
    zh: '查看平台变更记录详情',
    en: 'Read a platform change record',
    zhHint: '查看一条平台变更记录：新建了哪些门宿主实例、当时的定义，以及每项由谁确认。',
    enHint:
      'Shows one platform change record: the gate-host instances it created, their definitions as created, and who confirmed each.',
  },
  preview_roll_back_platform_change_segment: {
    zh: '预览撤销平台变更',
    en: 'Preview rolling back a platform change',
    zhHint:
      '看撤销会停用哪些实例、哪些已停用或已不在、哪些之后被改过（改过就撤销不了），以及还有哪些工作区部分要先在各自工作区撤销；不写入任何东西。',
    enHint:
      'Shows which instances rolling back would disable, which are disabled or gone already, which changed since (then it cannot roll back), and which workspace parts must be rolled back in their workspaces first. Writes nothing.',
  },
  roll_back_platform_change_segment: {
    zh: '撤销平台变更',
    en: 'Roll back a platform change',
    zhHint:
      '停用这条记录新建的门宿主实例（不删除，门标识保留历史；接入包保留），提案里还没决定的工作区部分随之撤回。已启用它的工作区仍能调用：要切断某个工作区，由它的所有者在能力目录里停用这个门的 Operation；在接入包里停用 Operation 会切断这个接入包下的所有实例。',
    enHint:
      "Disables the gate-host instances this record created (never deletes them, so each gate id keeps its history; the connector stays), and withdraws the proposal's workspace parts not yet decided. Workspaces that enabled an instance keep calling it: to cut one workspace off, its owner disables this gate's Operations in its catalog; disabling Operations on the connector cuts off every instance of that connector.",
  },
  platform_status: {
    zh: '查看服务状态',
    en: 'Service status',
    zhHint: '查看各服务健康，以及近30天模型用量。',
    enHint: 'Shows service health and 30-day model usage.',
  },
  platform_llm_usage_daily: {
    zh: '查看平台每天的模型用量',
    en: 'View platform daily model usage',
    zhHint: '按天查看所有工作区的模型调用与费用，可按工作区或模型拆分。',
    enHint: 'Shows model calls and cost across workspaces by day, split by workspace or model.',
  },
  list_modules: {
    zh: '查看模块',
    en: 'List modules',
    zhHint: '列出本部署附带的模块及安装情况。',
    enHint: 'Lists the modules this deployment ships and where they are installed.',
  },
  set_default_modules: {
    zh: '设置默认模块',
    en: 'Set default modules',
    zhHint: '设置新建工作区默认安装的模块。',
    enHint: 'Sets the modules every new workspace installs.',
  },

  // -----------------------------------------------------------------------------------------
  // Capabilities — workspace modules
  // -----------------------------------------------------------------------------------------
  list_workspace_modules: {
    zh: '查看工作区模块',
    en: 'List workspace modules',
    zhHint: '列出模块及其在本工作区的安装状态。',
    enHint: "Lists the modules and this workspace's install state.",
  },
  install_module: {
    zh: '安装模块',
    en: 'Install module',
    zhHint: '把模块的最新版本安装到本工作区。',
    enHint: "Installs a module's latest version into this workspace.",
  },
  upgrade_module: {
    zh: '升级模块',
    en: 'Upgrade module',
    zhHint: '把已安装的模块直接升到最新版本。',
    enHint: 'Advances an installed module straight to its latest version.',
  },
  // S11 P1-C: 能力包 · 可安装 (a module is a pack with one ontology part).
  list_packs: {
    zh: '查看能力包',
    en: 'List packs',
    zhHint: '列出本部署附带的能力包、各版本，以及本工作区装了哪一版、每部分由哪条安装记录装上。',
    enHint:
      'Lists the packs this deployment ships, their versions, which version this workspace has, and the install record behind each part.',
  },
  preview_pack_install: {
    zh: '预览安装能力包',
    en: 'Preview installing a pack',
    zhHint:
      '安装之前先看每部分会新增、修改、去掉哪些类型，会经过哪些版本，哪些改动会改变权限边界；不写入任何内容。',
    enHint:
      'Before installing, shows which types each part adds, changes or takes out, the versions it moves through, and which changes move an authority boundary; writes nothing.',
  },
  install_pack: {
    zh: '安装能力包',
    en: 'Install pack',
    zhHint: '按审阅过的内容把能力包的最新版本装进本工作区，留下一条安装记录。',
    enHint:
      "Installs the pack's latest version into this workspace as reviewed, leaving an install record.",
  },
  // S11 P1-B: 能力包 · 安装记录.
  list_change_segments: {
    zh: '列出安装记录',
    en: 'List install records',
    zhHint: '列出本工作区每次安装或升级能力包留下的安装记录，最新的在前。',
    enHint:
      'Lists the install records each pack install or upgrade left in this workspace, newest first.',
  },
  get_change_segment: {
    zh: '查看安装记录',
    en: 'View install record',
    zhHint: '查看一条安装记录改了什么，以及每项改动现在是否仍然生效。',
    enHint: 'Shows what one install record changed, and whether each change is still in effect.',
  },
  preview_roll_back_change_segment: {
    zh: '预览撤销安装记录',
    en: 'Preview rolling back an install record',
    zhHint:
      '撤销之前先看会退回到哪一版、哪些改动现在撤销不了、多少数据用到要去掉的类型；不写入任何内容。',
    enHint:
      'Before rolling back, shows what it returns to, which changes cannot be rolled back now, and how much data uses the types it takes out; writes nothing.',
  },
  roll_back_change_segment: {
    zh: '撤销安装记录',
    en: 'Roll back install record',
    zhHint:
      '把一条安装记录的每项改动退回原状（本体、Skill、Worker 各自退回上一版，或不再安装；Operation 把上一版的审批设置重新发布）；已有数据保留。',
    enHint:
      'Returns each change of an install record to what it was (each ontology, Skill or Worker goes back a version, or is no longer installed; an Operation publishes its previous approval settings again); data already written stays.',
  },
  // S11 P1-E: 安装记录 · 核验.
  verify_change_segment: {
    zh: '核验安装记录',
    en: 'Verify install record',
    zhHint:
      '检查一条安装记录写入的内容是否还在生效；能力包的记录还检查它要用到的系统是否已接入、能连通（只探测门的健康，不执行操作）；同一条记录 60 秒内只能核验一次。',
    enHint:
      "Checks that what an install record wrote is still in effect and, for a pack's record, that the systems the pack needs are connected and answering (it only probes each gate's health and runs nothing); once a minute per record at most.",
  },

  // -----------------------------------------------------------------------------------------
  // Lifecycle audit events (`lib/audit.ts` AUDIT_LIFECYCLE_ACTIONS) — read as events
  // -----------------------------------------------------------------------------------------
  'action_request.request': {
    zh: '动作请求已提交',
    en: 'Action requested',
    zhHint: '发起了一条待审批的动作请求。',
    enHint: 'An action request was filed for approval.',
  },
  'action_request.approve': {
    zh: '动作请求已批准',
    en: 'Action approved',
    zhHint: '动作请求获得批准，等待执行。',
    enHint: 'The action request was approved and awaits execution.',
  },
  'action_request.reject': {
    zh: '动作请求已拒绝',
    en: 'Action rejected',
    zhHint: '动作请求被拒绝，不会执行。',
    enHint: 'The action request was rejected and will not run.',
  },
  'action_request.start_execution': {
    zh: '动作开始执行',
    en: 'Execution started',
    zhHint: '已批准的动作开始在门上执行。',
    enHint: 'The approved action started running on the gate.',
  },
  'action_request.complete': {
    zh: '动作执行完成',
    en: 'Action completed',
    zhHint: '动作在门上执行成功。',
    enHint: 'The action ran successfully on the gate.',
  },
  // UX acceptance of #586 (P3-2): the name says who is checking — the platform, not the reader.
  'action_request.outcome_in_doubt': {
    zh: '结果不明，平台向门查询中',
    en: 'Action outcome unknown; the platform is asking the gate',
    zhHint:
      '执行请求发出后没有收到门的答复（超时，或请求可能已发出后连接断开），动作可能已经执行。动作留在「执行中」，平台约 10 分钟后向门查询这次请求并记下结果，不会重新执行；门说不清时标为「结果不明」交人核对。在这之前，同一个系统上不能和它同时执行的请求都会等它。',
    enHint:
      'The call got no answer from the gate after it was sent (a timeout, or the connection failed after the request may have been sent), so the action may have run. It stays executing; about 10 minutes later the platform asks the gate about it and records the answer, never running it again; if the gate cannot say, it is marked "outcome unknown" for a person to check. Until then, requests on the same system that cannot run alongside it wait for it.',
  },
  'action_request.fail': {
    zh: '动作没有成功',
    en: 'Action failed',
    zhHint:
      '三种之一，详情里的「失败类别」写明是哪种：没发出（什么都没执行）、被平台或门拒绝或执行失败、结果不明（可能已经执行，需要核对）。',
    enHint:
      'One of three, named by "failure kind" in the details: not sent (nothing ran), refused or failed by the platform or the gate, or outcome unknown (it may have run — check it).',
  },
  'action_request.compensate': {
    zh: '动作已补偿',
    en: 'Action compensated',
    zhHint: '对已执行的动作做了补偿处理。',
    enHint: 'A compensating step was applied to the executed action.',
  },
  'action_request.expire': {
    zh: '动作请求已过期',
    en: 'Action expired',
    zhHint: '动作请求没有在时限内处理，已过期。',
    enHint: 'The action request was not decided in time and expired.',
  },
  'action_request.withdraw': {
    zh: '动作请求已撤回',
    en: 'Action withdrawn',
    zhHint: '动作还没开始执行就被撤回（它所属的步骤被取消或在计划修订中移除），什么都没执行。',
    enHint:
      'The action was taken back before it started running (the step it belongs to was cancelled or revised away), so nothing ran.',
  },
  'task.queue': {
    zh: '任务已排队',
    en: 'Task queued',
    zhHint: '任务已创建，等待开始。',
    enHint: 'The task was created and is waiting to start.',
  },
  'task.start': {
    zh: '任务开始运行',
    en: 'Task started',
    zhHint: '任务开始运行。',
    enHint: 'The task started running.',
  },
  'task.await_approval': {
    zh: '任务等待审批',
    en: 'Task awaiting approval',
    zhHint: '任务暂停，等待一条动作请求被审批。',
    enHint: 'The task paused until an action request is decided.',
  },
  'task.resume': {
    zh: '任务已恢复',
    en: 'Task resumed',
    zhHint: '审批有了结果，任务继续运行。',
    enHint: 'The approval was decided and the task resumed.',
  },
  'task.complete': {
    zh: '任务已完成',
    en: 'Task completed',
    zhHint: '任务运行结束并提交了结果。',
    enHint: 'The task finished and posted its result.',
  },
  'task.fail': {
    zh: '任务失败',
    en: 'Task failed',
    zhHint: '任务运行失败。',
    enHint: 'The task failed.',
  },
  'task.cancel': {
    zh: '任务已取消',
    en: 'Task cancelled',
    zhHint: '任务被取消。',
    enHint: 'The task was cancelled.',
  },
  'task.result_fact_rejected': {
    zh: '结果中的事实被拒',
    en: 'Result fact rejected',
    zhHint: '任务结果里的一条事实没有通过校验，未写入。',
    enHint: "A fact in the task's result failed validation and was not written.",
  },
  'task.result_proposal_rejected': {
    zh: '结果中的操作提议被拒',
    en: 'Result proposal rejected',
    zhHint: '任务结果里提议的操作没有被接受。',
    enHint: "An operation proposed in the task's result was not accepted.",
  },
  'worker_run.provision': {
    zh: 'Worker 准备启动',
    en: 'Worker provisioning',
    zhHint: '为任务创建了 Worker 运行，正在准备容器。',
    enHint: 'A Worker run was created for the task; its container is being prepared.',
  },
  'worker_run.start': {
    zh: 'Worker 已启动',
    en: 'Worker started',
    zhHint: 'Worker 容器已启动，开始工作。',
    enHint: "The Worker's container started.",
  },
  'worker_run.terminate': {
    zh: 'Worker 已终止',
    en: 'Worker terminated',
    zhHint: 'Worker 运行结束，容器已停止。',
    enHint: 'The Worker run ended and its container stopped.',
  },
  'worker_run.spawn_failed': {
    zh: 'Worker 启动失败',
    en: 'Worker failed to start',
    zhHint: 'Worker 容器没能启动。',
    enHint: "The Worker's container failed to start.",
  },
  'chat.archive': {
    zh: '对话已归档',
    en: 'Chat archived',
    zhHint: '对话被归档，默认列表里不再显示。',
    enHint: 'The chat was archived and left the default list.',
  },
  'chat.unarchive': {
    zh: '对话已恢复',
    en: 'Chat restored',
    zhHint: '已归档的对话被恢复到列表。',
    enHint: 'The archived chat was restored to the list.',
  },
  'chat.rename': {
    zh: '对话已改名',
    en: 'Chat renamed',
    zhHint: '对话标题被修改。',
    enHint: "The chat's title was changed.",
  },
  'connection.request_cancelled': {
    zh: '连接申请已取消',
    en: 'Connection request cancelled',
    zhHint: '一条待处理的连接申请被取消：申请人撤回，或所有者拒绝。',
    enHint:
      'A pending connection request was cancelled: withdrawn by its requester, or declined by the owner.',
  },
  // Legacy 254: the owner enabled the gate instance a member asked for — one row per request.
  'connection.request_completed': {
    zh: '启用申请已完成',
    en: 'Enable request completed',
    zhHint: '所有者在本工作区启用了这个门实例，申请随之完成；记录谁申请、谁启用。',
    enHint:
      'The owner enabled the gate instance here, which completed the request; records who asked and who enabled it.',
  },
  // S11 AA5a-1 (the AA5 plan's F1; `application/admin-agent/trial.ts`).
  'connection.trial_self_connect': {
    zh: '按试验例外放行连接',
    en: 'Connection allowed for trial',
    zhHint:
      '平台把这一类系统设为平台预置，工作区本不能自己接入；这里是平台管理员在试验工作区里申请或完成了这个连接，按试验工作区的例外放行。',
    enHint:
      'The platform provides this kind of system as a preset, so a workspace cannot normally connect it itself; here a platform administrator requested or completed the connection in a trial workspace, which the trial-workspace exception allows.',
  },
  // Legacy 1074 site 10 (`application/gateway/connection-handlers.ts`).
  'connection.not_created': {
    zh: '连接没有建成',
    en: 'Connection not created',
    zhHint:
      '连接通过了检查，但在读清单、存凭据或落库时停下，没有建成；记录停在哪一步和原因代码。凭据已存到门上或可能已存（门没回话）的，还记录是否已从门上撤回。',
    enHint:
      'The connection passed its checks but stopped while reading the manifest, storing the credential or landing, and was not created; records the stage and the reason code, and, if the credential had or may have reached the gate (the gate did not answer), whether it was withdrawn.',
  },
  'gatekeeper.self_connected': {
    zh: '自接入的门已建成',
    en: 'Self-connected gate created',
    zhHint: '工作区自己接入的系统建成了门；记录凭据存在谁名下，以及它完成的连接申请。',
    enHint:
      'A system the workspace connected itself now has its gate; records whose account holds the credential and the connection request it completed.',
  },
  facts_not_reobserved: {
    zh: '未再观测的事实已作废',
    en: 'Unobserved facts retired',
    zhHint: '采集器本次没有再看到的事实被自动作废。',
    enHint: 'Facts the collector no longer saw were invalidated automatically.',
  },
  // Legacy 530: `application/platform/platform-ontology.ts`, at the kernel's start.
  'ontology.platform_meta_published': {
    zh: '平台本体已更新',
    en: 'Platform ontology updated',
    zhHint: '平台升级后，把新增的平台类型补进了这个工作区。',
    enHint: 'After an upgrade, the platform added its new types to this workspace.',
  },
  ontology_violation: {
    zh: '写入不符合本体',
    en: 'Ontology violation',
    zhHint: '写入的关系不符合本体约束，被拒绝或告警。',
    enHint: 'A link write did not fit the ontology; it was refused or flagged.',
  },
  // UX acceptance of #650 (P3-1/P3-2): named as 能力包 · 安装记录 names them — each pack install
  // or upgrade is one 安装记录, each thing it changed one 改动项.
  'change_item.apply': {
    zh: '改动项已写入',
    en: 'Change written',
    zhHint:
      '安装或升级能力包时，安装记录里的一项改动已写入（如发布的本体版本），记下来源、前后版本和确认人。在「能力包 · 安装记录」里查看。',
    enHint:
      'A change of an install record was written when a pack was installed or upgraded (such as the ontology version it published), with its source, before / after and who confirmed it. See Packs · Install records.',
  },
  'change_item.roll_back': {
    zh: '改动项已撤销',
    en: 'Change rolled back',
    zhHint:
      '撤销安装记录时，其中一项改动已退回原状（本体退回上一版，或不再安装），记下前后版本和确认人。',
    enHint:
      'A change of an install record was returned to what it was when the record was rolled back (the ontology went back a version, or is no longer installed), with before / after and who confirmed it.',
  },
  // S11 P1-E: one row per verification, a person's or the one right after an install.
  // S11 GO1–GO5 (legacy 366): a goal's own lifecycle, its steps and plan revisions, and the
  // actions a goal's reconcile writes — lifecycle rows outside a capability dispatch.
  'goal_run.propose': {
    zh: '目标已提出',
    en: 'Goal proposed',
    zhHint: '入口智能体提出了一个目标，等请求人确认计划。',
    enHint: 'The entry agent proposed a goal, awaiting its requester’s confirmation of the plan.',
  },
  'goal_run.confirm': {
    zh: '目标已确认',
    en: 'Goal confirmed',
    zhHint: '请求人确认了计划，目标开始执行。',
    enHint: 'The requester confirmed the plan and the goal started.',
  },
  'goal_run.reject': {
    zh: '目标已驳回',
    en: 'Goal rejected',
    zhHint: '提议被驳回，目标取消，没有执行过。',
    enHint: 'The proposal was rejected and the goal cancelled before it ran.',
  },
  'goal_run.pause': {
    zh: '目标已暂停',
    en: 'Goal paused',
    zhHint: '目标暂停，记下原因；所有者暂停别人的目标即锁定。',
    enHint: 'The goal paused, with its reason; an owner pausing someone else’s goal holds it.',
  },
  'goal_run.hold': {
    zh: '目标已锁定',
    en: 'Goal held',
    zhHint: '工作区所有者锁定了已暂停的目标，请求人要等解除后才能继续。',
    enHint:
      'A workspace owner held a paused goal; its requester can resume it once the hold is lifted.',
  },
  'goal_run.release_hold': {
    zh: '目标已解除锁定',
    en: 'Goal hold lifted',
    zhHint: '所有者解除了锁定，目标仍暂停，等请求人决定。',
    enHint: 'An owner lifted the hold; the goal stays paused for its requester to decide.',
  },
  'goal_run.resume': {
    zh: '目标已继续',
    en: 'Goal resumed',
    zhHint: '请求人让暂停的目标继续推进。',
    enHint: 'The requester resumed the paused goal.',
  },
  // C-006 TR2: a person's changes to a scheduled task (`application/trigger/service.ts`).
  'trigger.create': {
    zh: '定时任务已创建',
    en: 'Scheduled task created',
    zhHint: '创建人建了定时任务，立即生效，第 1 版由本人确认。',
    enHint: 'Its creator made a scheduled task, active at once; revision 1 confirmed by them.',
  },
  'trigger.revise': {
    zh: '定时任务已修改',
    en: 'Scheduled task revised',
    zhHint: '创建人改了定时任务，生成新的一版，已在跑的不受影响。',
    enHint:
      'Its creator changed the scheduled task: a new revision; a run already started keeps its own.',
  },
  'trigger.pause': {
    zh: '定时任务已暂停',
    en: 'Scheduled task paused',
    zhHint: '定时任务暂停，不再到点发起；所有者暂停别人的即锁定。',
    enHint: 'The scheduled task stopped firing; an owner pausing someone else’s holds it.',
  },
  'trigger.hold': {
    zh: '定时任务已锁定',
    en: 'Scheduled task held',
    zhHint: '工作区所有者锁定了已暂停的定时任务，创建人要等解除后才能恢复。',
    enHint:
      'A workspace owner held a paused scheduled task; its creator can resume it once the hold is lifted.',
  },
  'trigger.release_hold': {
    zh: '定时任务已解除锁定',
    en: 'Scheduled task hold lifted',
    zhHint: '所有者解除了锁定，定时任务仍暂停，等创建人决定。',
    enHint: 'An owner lifted the hold; the scheduled task stays paused for its creator to decide.',
  },
  'trigger.resume': {
    zh: '定时任务已恢复',
    en: 'Scheduled task resumed',
    zhHint: '创建人恢复了暂停的定时任务，从下一个时间点起到点发起。',
    enHint: 'Its creator resumed the paused scheduled task; it fires from its next time.',
  },
  'trigger.delete': {
    zh: '定时任务已删除',
    en: 'Scheduled task deleted',
    zhHint: '定时任务删除，不再启动；运行记录、目标和审计都保留。',
    enHint: 'The scheduled task will never fire again; its runs, goals and audit stay.',
  },
  // C-006 TR3: the platform's own records of a scheduled task's runs (`application/trigger/fire.ts`).
  'trigger.missed': {
    zh: '定时任务错过时间点',
    en: 'Scheduled task missed times',
    zhHint: '平台停机或总开关关着期间错过的时间点逐个记为错过，之后只补跑最近一次。',
    enHint:
      'Times passed while the platform was down or scheduled tasks were off are each recorded missed; only the latest one runs to catch up.',
  },
  'trigger.auto_pause': {
    zh: '定时任务被平台暂停',
    en: 'Scheduled task paused by the platform',
    zhHint: '连续失败到上限、创建人失去权限或流程不再发布时，平台暂停它，等创建人处理后恢复。',
    enHint:
      'Failures in a row reached its limit, its creator lost the right to run it, or its procedure is no longer published; its creator resumes it.',
  },
  'trigger.end': {
    zh: '定时任务已结束',
    en: 'Scheduled task ended',
    zhHint: '最后一个时间点已运行，定时任务不再发起；运行记录和目标都保留。',
    enHint: 'Its last time has run; it will not fire again. Its runs and goals stay.',
  },
  // C-006 TR3c: an entry agent's proposal and its person's decision (`application/trigger/proposals.ts`).
  'trigger.propose': {
    zh: '入口智能体提议定时任务',
    en: 'Scheduled task proposed',
    zhHint: '入口智能体替它代表的人提议了一个定时任务或一份改动，本人确认前不会运行。',
    enHint:
      'An entry agent proposed a scheduled task, or a change to one, for the person it acts for; nothing runs until they confirm it.',
  },
  'trigger.confirm': {
    zh: '定时任务提议已确认',
    en: 'Scheduled task proposal confirmed',
    zhHint: '本人确认了入口智能体的提议：新的定时任务生效，或这份改动成为正在生效的版本。',
    enHint:
      'Its person confirmed the entry agent’s proposal: a new scheduled task is active, or the change is the revision in force.',
  },
  'trigger.reject': {
    zh: '定时任务提议已拒绝',
    en: 'Scheduled task proposal turned down',
    zhHint: '本人拒绝了入口智能体的提议：新的定时任务作废，或正在生效的版本不变。',
    enHint:
      'Its person turned the entry agent’s proposal down: a new scheduled task is discarded, or the revision in force stays.',
  },
  'trigger.expire': {
    zh: '定时任务提议已作废',
    en: 'Scheduled task proposal lapsed',
    zhHint: '提议过了确认期限，或本人先改了、删了这个定时任务，提议作废。',
    enHint:
      'The proposal was not confirmed in time, or its person changed or deleted the scheduled task first, so it lapsed.',
  },
  'goal_run.revise': {
    zh: '目标计划已修订',
    en: 'Goal plan revised',
    zhHint: '请求人修订了暂停中目标的计划。',
    enHint: 'The requester revised the plan of a paused goal.',
  },
  'goal_run.verify': {
    zh: '目标进入验收',
    en: 'Goal verifying',
    zhHint: '所有步骤做完，平台开始跑目标的验收检查。',
    enHint: 'Every step is done; the platform runs the goal’s acceptance checks.',
  },
  'goal_run.ask_confirmation': {
    zh: '等请求人确认',
    en: 'Asked the requester',
    zhHint: '平台能做的验收都已通过（或没有），只等请求人确认是否达成；每次进入验收只问一次。',
    enHint:
      'Every check the platform makes passed (or there is none); the goal waits for its requester’s word alone. Asked once each time it verifies.',
  },
  'goal_run.complete': {
    zh: '目标已结束',
    en: 'Goal ended',
    zhHint: '目标结束，记下结果（达成或未达成）和依据。',
    enHint: 'The goal ended, with its outcome (achieved or not) and the basis for it.',
  },
  'goal_run.refute': {
    zh: '目标标为没达成',
    en: 'Goal marked as not achieved',
    zhHint: '请求人在目标达成之后，把它标为没达成；原来的结果不变。',
    enHint:
      'After the goal ended achieved, its requester marked it as not achieved after all; the recorded outcome stays.',
  },
  'goal_run.withdraw_refutation': {
    zh: '撤回「没达成」标记',
    en: 'Not-achieved mark withdrawn',
    zhHint: '请求人撤回了把目标标为没达成的标记，目标又算作达成。',
    enHint:
      'The requester withdrew their mark that the goal was not achieved; it counts as achieved again.',
  },
  'goal_run.report': {
    zh: '目标已汇报',
    en: 'Goal reported',
    zhHint: '定时任务的只读运行步骤都做完了：没有验收，不判达成与否，结果在定时任务的对话里。',
    enHint:
      'A scheduled task’s read-only run finished its steps: nothing was checked, so it is neither achieved nor not achieved; its results are in the scheduled task’s chat.',
  },
  'goal_run.fail': {
    zh: '目标已失败',
    en: 'Goal failed',
    zhHint: '目标没法再推进，以失败结束。',
    enHint: 'The goal could not go on and ended as failed.',
  },
  'goal_run.cancel': {
    zh: '目标已取消',
    en: 'Goal cancelled',
    zhHint: '目标被取消：没结束的步骤取消，没开始的动作撤回。',
    enHint: 'The goal was cancelled: steps not ended cancelled, actions not started withdrawn.',
  },
  'goal_run.finish_cancel': {
    zh: '目标取消完成',
    en: 'Goal cancel finished',
    zhHint: '取消时还在执行的动作都已结束，目标取消完成。',
    enHint: 'The actions still executing at the cancel have ended; the cancel is done.',
  },
  'goal_run.cleanup_finished': {
    zh: '取消残留已清理',
    en: 'Cancel leftovers cleared',
    zhHint: '取消时还在跑的任务和动作都已结束，没有残留了。',
    enHint: 'The tasks and actions still running at the cancel have ended; nothing is left.',
  },
  'goal_run.pause_noted': {
    zh: '暂停原因已补记',
    en: 'Pause cause noted',
    zhHint: '目标已经暂停时又出现了新的暂停原因，只记一笔，不改状态。',
    enHint: 'A further cause to pause arose while the goal was already paused; recorded only.',
  },
  'goal_run.advance_failing': {
    zh: '目标推进连续出错',
    en: 'Goal advance failing',
    zhHint: '平台推进这个目标连续出错，已达上限，需要人看一下。',
    enHint: 'Advancing this goal failed repeatedly, up to the limit; a person should look.',
  },
  'goal_run.acceptance_round': {
    zh: '验收开始新一轮',
    en: 'Acceptance round opened',
    zhHint: '平台为目标开始了一轮验收检查。',
    enHint: 'The platform opened a round of the goal’s acceptance checks.',
  },
  'goal_run.acceptance_check': {
    zh: '验收检查有结果',
    en: 'Acceptance check attempted',
    zhHint: '平台对目标的一项验收检查试了一次，记下结果或下次再试。',
    enHint:
      'The platform tried one of the goal’s acceptance checks, recording its result or the next try.',
  },
  'goal_run.step_acceptance_round': {
    zh: '步骤验收开始新一轮',
    en: 'Step acceptance round opened',
    zhHint: '平台为一个步骤开始了一轮自验收检查。',
    enHint: 'The platform opened a round of a step’s own acceptance checks.',
  },
  'goal_run.step_acceptance_check': {
    zh: '步骤验收检查有结果',
    en: 'Step acceptance check attempted',
    zhHint: '平台对一个步骤的验收检查试了一次，记下结果或下次再试。',
    enHint:
      'The platform tried one of a step’s acceptance checks, recording its result or the next try.',
  },
  'goal_run.absence_baseline': {
    zh: '先看要删的东西在不在',
    en: 'Absence baseline looked at',
    zhHint:
      '目标开始做之前，平台用“确认不存在”检查的同一调用先看一次，记下它当时在、已经不在，或者没看成。',
    enHint:
      'Before the goal’s work, the platform looked with an absence check’s call, recording that the thing was there, was already not there, or could not be looked at.',
  },
  'goal_run.check_baseline': {
    zh: '先看验收检查成不成立',
    en: 'Check baseline looked at',
    zhHint:
      '目标开始做之前，平台用验收检查同一条规则先看一次，记下它当时成立、不成立，或者没看成。',
    enHint:
      'Before the goal’s work, the platform looked at an acceptance check by its own rule, recording that it held, did not hold, or could not be looked at.',
  },
  'step_run.create': {
    zh: '目标步骤已建立',
    en: 'Goal step created',
    zhHint: '按确认或修订后的计划建立了一个步骤。',
    enHint: 'A step was created from the confirmed or revised plan.',
  },
  'step_run.unblock': {
    zh: '目标步骤可以开始',
    en: 'Goal step ready',
    zhHint: '步骤依赖的步骤都完成了，可以开始。',
    enHint: 'Every step it depends on is done; the step can start.',
  },
  'step_run.start': {
    zh: '目标步骤已开始',
    en: 'Goal step started',
    zhHint: '步骤开始一次尝试，派出任务。',
    enHint: 'The step started an attempt and dispatched a task.',
  },
  // GO19a (`application/goal/step-approvals.ts`): a checkpoint of a goal. A person agrees or not,
  // the checkpoint passes or not; 「批准」 and 「拒绝」 are an action's words.
  'step_approval.create': {
    zh: '检查点开始等人决定',
    en: 'Checkpoint opened',
    zhHint: '目标走到一个检查点，停在那里等人决定。',
    enHint: 'A goal reached a checkpoint and waits there for a person to decide.',
  },
  'step_approval.approve': {
    zh: '检查点已通过',
    en: 'Checkpoint passed',
    zhHint: '有人决定计划可以继续，检查点后面的步骤可以开始。',
    enHint: 'A person decided the plan may go on; the steps after the checkpoint can start.',
  },
  'step_approval.reject': {
    zh: '检查点没有通过',
    en: 'Checkpoint not passed',
    zhHint: '有人不同意计划照现在这样继续，目标停下来交给请求人。',
    enHint: 'A person disagreed with going on as planned; the goal stops for its requester.',
  },
  'step_approval.expire': {
    zh: '检查点过期',
    en: 'Checkpoint expired',
    zhHint: '到时间没有人决定。过期从不算通过。',
    enHint: 'Nobody decided in time. Running out of time never counts as a pass.',
  },
  'step_approval.withdraw': {
    zh: '检查点撤回',
    en: 'Checkpoint withdrawn',
    zhHint: '检查点所在的步骤不再等了（目标取消、结束，或计划修订掉了这一步），不用再决定。',
    enHint:
      'Its step no longer waits (the goal was cancelled or ended, or a revision dropped the step), so there is nothing left to decide.',
  },
  'step_run.wait': {
    zh: '目标步骤在等待',
    en: 'Goal step waiting',
    zhHint: '步骤在等审批、核对或验收。',
    enHint: 'The step waits on an approval, a check or its acceptance.',
  },
  'step_run.resume': {
    zh: '目标步骤继续',
    en: 'Goal step resumed',
    zhHint: '步骤等的事有了结果，继续运行。',
    enHint: 'What the step waited on settled; it runs on.',
  },
  'step_run.succeed': {
    zh: '目标步骤已完成',
    en: 'Goal step succeeded',
    zhHint: '步骤的输出、动作和自验收都通过了。',
    enHint: 'The step’s output, actions and own acceptance all passed.',
  },
  'step_run.fail': {
    zh: '目标步骤已失败',
    en: 'Goal step failed',
    zhHint: '步骤失败，记下失败类别。',
    enHint: 'The step failed, with its failure category.',
  },
  'step_run.retry': {
    zh: '目标步骤重试',
    en: 'Goal step retried',
    zhHint: '失败的步骤被送回去重试。',
    enHint: 'A failed step was sent back to try again.',
  },
  'step_run.continue': {
    zh: '目标步骤续作',
    en: 'Goal step continued',
    zhHint: '这次尝试快用完 Token 预算、还有没做完的事，步骤带着它的交接开始下一次尝试。',
    enHint:
      'The attempt neared its token budget with work left; the step starts its next attempt from the handoff.',
  },
  'step_run.supersede': {
    zh: '目标步骤被修订替换',
    en: 'Goal step superseded',
    zhHint: '计划修订后，这个步骤不再执行或换成了新的一版。',
    enHint: 'After a plan revision the step no longer runs, or was replaced by a new version.',
  },
  'step_run.cancel': {
    zh: '目标步骤已取消',
    en: 'Goal step cancelled',
    zhHint: '目标取消时，这个步骤随之取消。',
    enHint: 'The step was cancelled with its goal.',
  },
  'step_run.skip': {
    zh: '目标步骤已跳过',
    en: 'Goal step skipped',
    zhHint: '目标按请求人的判定结束时，还没开始的步骤被跳过。',
    enHint: 'A step not started was skipped when the goal ended on its requester’s word.',
  },
  'plan_revision.accept': {
    zh: '计划版本已采纳',
    en: 'Plan revision accepted',
    zhHint: '一版计划被采纳，成为目标当前执行的计划。',
    enHint: 'A plan revision was accepted and became the plan the goal runs.',
  },
  'plan_revision.reject': {
    zh: '计划版本已驳回',
    en: 'Plan revision rejected',
    zhHint: '提出的计划被驳回。',
    enHint: 'A proposed plan was rejected.',
  },
  // S11 GO9a (kernel application/goal/planning-rounds.ts, planner.ts).
  'goal_run.planner_granted': {
    zh: '已允许目标规划器',
    en: 'Goal planner allowed',
    zhHint: '请求人确认目标时，允许目标规划器在步骤失败、需要人决定，或目标的验收没通过时提修订。',
    enHint:
      'On confirming the goal, its requester let the goal planner propose a revision when a step fails for a person, or the goal’s acceptance does not pass.',
  },
  'goal_planning_round.open': {
    zh: '规划器开始一轮规划',
    en: 'Planning round opened',
    zhHint:
      '一个步骤失败、需要人决定，或目标的验收没通过，目标规划器开始为它拟修订，或因预算、权限等原因没能开始。',
    enHint:
      'A step failed for a person, or the goal’s acceptance did not pass, and the goal planner started on a revision for it, or could not start (budget, authority).',
  },
  'goal_planning_round.settle': {
    zh: '一轮规划结束',
    en: 'Planning round settled',
    zhHint:
      '目标规划器的一轮规划结束：提了修订、认为无需修订、没有结果，或因目标已不在暂停中而作废。',
    enHint:
      'A round of the goal planner ended: it proposed a revision, found none would help, had no result, or was dropped because the goal left its pause.',
  },
  'plan_revision.propose': {
    zh: '规划器提了修订',
    en: 'Planner proposed a revision',
    zhHint: '目标规划器为暂停中的目标提了一版计划，等请求人接受或拒绝。',
    enHint:
      'The goal planner proposed a plan revision for the paused goal, for its requester to accept or reject.',
  },
  // S11 GO8b (kernel application/goal/trial-approvals.ts).
  'step_trial.approve': {
    zh: '已批准 Skill 试用',
    en: 'Draft Skill trial approved',
    zhHint:
      '有人批准了目标某一步试用尚未发布的 Skill 草稿：只对这一步的这一次运行有效，草稿改动后批准失效。',
    enHint:
      'A person approved one step of a goal trying Skills that are still drafts: it holds for that step’s one run only, and lapses if a draft changes.',
  },
  // S10 E3-2a (kernel application/eval-session, application/eval): an evaluation trial's Worker
  // calling a fixture gate, and the trial ending.
  'evaluation.fixture_call': {
    zh: '评测夹具调用',
    en: 'Evaluation fixture call',
    zhHint: '评测试跑的 Worker 调用了夹具门，由用例的夹具规则作答，没有调用真实系统。',
    enHint:
      'An evaluation trial’s Worker called a fixture gate; the case’s fixture rules answered it and no real system was called.',
  },
  'evaluation.trial_end': {
    zh: '评测试跑结束',
    en: 'Evaluation trial ended',
    zhHint: '一次评测试跑结束：按断言判了分，或没有结果（出错）。',
    enHint: 'An evaluation trial ended: judged by its assertions, or errored without a result.',
  },
  // S10 E3-2b (kernel application/eval draft-evaluations): a draft evaluation's stage starting or
  // skipped, and its verdict.
  'evaluation.draft_stage': {
    zh: '草稿评测阶段',
    en: 'Draft evaluation stage',
    zhHint: '草稿评测进入下一个阶段，或跳过了它（没有用例、没有选机制，或预算不够）。',
    enHint:
      'A draft evaluation moved on to its next stage, or skipped it (no case, no mechanism chosen, or not enough budget).',
  },
  'evaluation.draft_verdict': {
    zh: '草稿评测结论',
    en: 'Draft evaluation verdict',
    zhHint: '草稿评测结束，给出了结论和理由。',
    enHint: 'A draft evaluation ended with its verdict and why.',
  },
  // S10 E3-1c (kernel application/eval-seal): evaluation content stopped on its way to an agent.
  'evaluation.content_withheld': {
    zh: '评测内容被拦下',
    en: 'Evaluation content withheld',
    zhHint:
      '要交给智能体的内容里有评测用例集保留的部分，已拦下：调用结果没有返回、Worker 没有启动，或聊天消息没有发出。',
    enHint:
      'Content on its way to an agent held text an evaluation suite keeps back, so it was stopped: a call’s result was not returned, a Worker was not started, or a chat message was not sent.',
  },
  // S10 E3-2c (kernel application/eval-seal hold.ts): the seal's pause, and what it refused.
  'evaluation.seal_hold_opened': {
    zh: '智能体被评测防泄漏暂停',
    en: 'Agents paused by the evaluation seal',
    zhHint:
      '24 小时内 5 次拦下了要交给同一个人（或评测）名下智能体的评测保留内容，像是在逐字试探，于是暂停了这些智能体，直到工作区所有者解除。',
    enHint:
      'Content reserved for evaluation was stopped on its way to the agents of one person (or of evaluation) 5 times within 24 hours, the pattern of probing, so those agents were paused until the workspace owner releases them.',
  },
  'evaluation.seal_hold_refused': {
    zh: '暂停中的智能体被拒绝',
    en: 'Refused while paused',
    zhHint: '这些智能体正被评测防泄漏暂停，这次调用、Worker 启动、对话或评测没有执行。',
    enHint:
      'These agents are paused by the evaluation seal, so this call, Worker start, chat turn or evaluation did not run.',
  },
  'task.budget_handed_down': {
    zh: '预算已借给子任务',
    en: 'Budget lent to a child task',
    zhHint:
      '这个任务起了一个子任务，子任务的 Token 预算从这个任务没用完的部分里借走；子任务结束时没用完的会还回来。',
    enHint:
      'This task started a child task, whose token budget came out of what this task had not spent; what the child does not spend comes back when it ends.',
  },
  'task.budget_handed_back': {
    zh: '子任务已还回预算',
    en: 'Child task returned its budget',
    zhHint: '子任务结束了，它从这个任务借走、没用完的 Token 预算还回了这个任务。',
    enHint:
      'A child task ended, and the part of the token budget it had from this task and did not spend came back to this task.',
  },
  // Legacy 967 stage 3 (W3-3, kernel application/task/continuation.ts).
  'task.continue': {
    zh: '任务已续作',
    en: 'Task continued',
    zhHint:
      '上一个任务快用完 Token 预算时还有没做完的事，平台以同一个人的身份起了这个任务接着做：同一个 Worker、同样的输入，新的预算，权限不超过上一个任务。',
    enHint:
      'The task before this one neared its token budget with work left, so the platform started this one for the same person to carry on: the same Worker and input, a fresh budget, and no wider scope than the task before.',
  },
  'task.not_continued': {
    zh: '任务未续作',
    en: 'Task not continued',
    zhHint: '这个任务快用完 Token 预算时还有没做完的事，但没有接着做；原因见下。',
    enHint:
      'This task neared its token budget with work left but was not carried on; the reason is below.',
  },
  'action_request.release': {
    zh: '动作已放行',
    en: 'Action released',
    zhHint: '计划修订去掉了一个步骤，它已提交的动作被放行，照常执行。',
    enHint:
      'A plan revision removed a step; an action it had submitted was released to run as usual.',
  },
  'action_request.reconcile': {
    zh: '动作核对结果已记录',
    en: 'Action finding recorded',
    zhHint: '有人记下结果不明的动作是否生效。',
    enHint: 'A person recorded whether an action whose outcome was unknown took effect.',
  },
  'action_request.reexecute': {
    zh: '动作已决定重新执行',
    en: 'Action re-run decided',
    zhHint: '结果不明且未见效果的动作被决定重新执行，新请求照常审批。',
    enHint:
      'An action of unknown outcome, found without effect, is to run again; the new request is approved as usual.',
  },
  'action_request.reconcile_check': {
    zh: '平台核对动作有结果',
    en: 'Action platform check attempted',
    zhHint: '平台对结果不明的动作做了一次核对，记下结果或下次再试。',
    enHint:
      'The platform checked an action of unknown outcome once, recording its result or the next try.',
  },
  'change_segment.verify': {
    zh: '安装记录已核验',
    en: 'Install record verified',
    zhHint:
      '核验了一条安装记录：写入的内容是否还在生效、要用到的系统是否接好并能连通，记下结果、谁核验的，以及是手动还是装完自动（自动的记在安装人名下）。',
    enHint:
      'An install record was verified: whether what it wrote is still in effect and whether the systems it needs are connected and answering, with the result, who ran it, and whether a person asked or it ran right after the install (recorded under the installer).',
  },

  // -----------------------------------------------------------------------------------------
  // Other workspace audit events (kernel handlers and migrations, not capability names)
  // -----------------------------------------------------------------------------------------
  'operation.description_updated': {
    zh: '操作说明已更新',
    en: 'Operation description updated',
    zhHint: '一个操作的说明文字被修改。',
    enHint: "An operation's description was edited.",
  },
  'operation.governance_refreshed': {
    zh: '操作治理设置已同步',
    en: 'Operation governance synced',
    zhHint: '操作的模式与影响面已按门的公告更新。',
    enHint: "An operation's mode and blast radius were aligned to the gate.",
  },
  'gatekeeper.address_changed': {
    zh: '门已换到新地址',
    en: 'Gate moved to a new address',
    zhHint: '平台管理员批准后，门和它的连接换到了新地址；旧主机上的账号凭证由所有者自己清除。',
    enHint:
      'Approved by a platform administrator: the gate and its connection moved; account credentials on the old host are the owner’s to clear.',
  },
  'gatekeeper.self_connection_linked': {
    zh: '门已改由平台实例接入',
    en: 'Gate moved to a platform instance',
    zhHint: '一个工作区自己接入的门在启用同地址的平台实例时，改为由平台实例接入。',
    enHint:
      'A gate the workspace connected itself now comes from the platform instance at its address.',
  },
  // Legacy sweep (console batch, 2026-10-16): `gate-instance-handlers.ts` writes one per revision
  // draft a gate's changed manifest opened (`reason: 'definition_changed'`).
  'operation.revision_drafted': {
    zh: '已生成修订草稿',
    en: 'Revision draft opened',
    zhHint: '门的定义变了，平台为这个操作生成了一份待发布的修订草稿。',
    enHint: "The gate's definition changed, so a revision draft of the operation was opened.",
  },
  'draft.expired': {
    zh: '过期草稿已清理',
    en: 'Stale draft removed',
    zhHint: '长期没有发布的草稿被定期清理删除。',
    enHint: 'A draft left unpublished too long was swept away.',
  },
  'agent_profile.lists_reset_to_follow_grants': {
    zh: '智能体清单已重置',
    en: 'Agent lists reset',
    zhHint: '升级时，智能体的启用清单改为跟随授权。',
    enHint: "An upgrade reset the agent's lists to follow its grants.",
  },
  'policy.auto_approve_rescoped': {
    zh: '自动批准规则已调整',
    en: 'Auto-approval rescoped',
    zhHint: '升级时调整了一条自动批准规则的适用范围。',
    enHint: "An upgrade changed an auto-approval rule's scope.",
  },
  // Legacy 218 (governance 0020): an existing 「总是允许」 rule bound to, or suspended without, the
  // definition it allows.
  'policy.auto_approve_definition_bound': {
    zh: '自动批准规则已绑定定义',
    en: 'Auto-approval bound to a definition',
    zhHint: '升级时，「总是允许」规则记下了它允许的那一版定义：设置者在这个门上最后批准的那一版。',
    enHint:
      'An upgrade made an “Always allow” rule name the definition it allows: the one its writer last approved on this gate.',
  },
  'policy.auto_approve_definition_unproven': {
    zh: '自动批准规则已暂停',
    en: 'Auto-approval suspended',
    zhHint: '升级时查不到「总是允许」当初允许的是哪一版定义，规则先暂停，等有人重新允许当前定义。',
    enHint:
      'An upgrade could not tell which definition an “Always allow” rule was given for, so it is suspended until someone allows the current one again.',
  },
  'agent_policy.auto_approve_low_default_applied': {
    zh: '低影响自动批准已开启',
    en: 'Low-impact auto-approval on',
    zhHint: '升级时按新默认值开启了低影响动作的自动批准。',
    enHint: 'An upgrade turned on low-impact auto-approval by the new default.',
  },
  'principal.auditor_handles_revoked': {
    zh: '审计员凭证已吊销',
    en: 'Auditor Handles revoked',
    zhHint: '升级时吊销了审计员的旧凭证，下一轮重新签发。',
    enHint: "An upgrade revoked an auditor's old Handles; new ones come next turn.",
  },
  'principal.container_handles_revoked': {
    zh: '容器旧凭证已吊销',
    en: 'Container Handles revoked',
    zhHint: '升级时吊销了放在容器环境变量里的旧凭证。',
    enHint: "An upgrade revoked old Handles kept in a container's environment.",
  },
  'principal.revoked_session_handles_revoked': {
    zh: '已结束会话的凭证已吊销',
    en: 'Ended sessions’ Handles revoked',
    zhHint: '升级时吊销了会话已结束、却仍然有效的凭证（停用工作区、换角色留下的）。',
    enHint:
      'An upgrade revoked Handles still valid under sessions that had ended (left by a disabled workspace or a role change).',
  },
  'principal.disabled_authority_handles_revoked': {
    zh: '已停用者的凭证已吊销',
    en: 'Disabled authority’s Handles revoked',
    zhHint: '升级时吊销了仍然有效、却代表已停用的成员、用户或工作区的凭证。',
    enHint:
      'An upgrade revoked Handles still valid while acting for a member, user or workspace that had been disabled.',
  },
  'principal.disabled_api_key_cleared': {
    zh: '停用成员 key 已清除',
    en: 'Disabled member’s key cleared',
    zhHint: '升级时清掉了停用时留在成员上的 API key；成员停用后这把 key 本来就不能登录。',
    enHint:
      'An upgrade cleared the API key a disable had left on a member; it could not sign in once the member was disabled.',
  },

  // -----------------------------------------------------------------------------------------
  // Platform audit events (`workspace_id` null, not capability names)
  // -----------------------------------------------------------------------------------------
  'workspace.created': {
    zh: '工作区已创建',
    en: 'Workspace created',
    zhHint:
      '记录新工作区及其默认安装的模块；同一 id 之后若有一条「工作区创建失败」，这个工作区没有建成。',
    enHint:
      'Records a new workspace and the modules it installs by default; a later “Workspace creation failed” row with the same id means it was never made.',
  },
  'workspace.create_failed': {
    zh: '工作区创建失败',
    en: 'Workspace creation failed',
    zhHint: '创建工作区的第二步（建出工作区本身）失败了，什么也没有建；记下调用者收到的错误码。',
    enHint:
      'The second step of creating a workspace (making the workspace itself) failed and nothing was made; records the error code the caller got.',
  },
  'user.identity_claimed': {
    zh: '账号已认领',
    en: 'Account claimed',
    zhHint: '一个 API key 身份被认领为平台登录账号。',
    enHint: 'An API-key identity was claimed as a platform login.',
  },
  // Legacy 965: `POST /api/auth/password` (`application/identity/credentials.ts`).
  'user.password_changed': {
    zh: '本人修改密码',
    en: 'Own password changed',
    zhHint:
      '用户自己改了登录密码：这个人的其他控制台会话、各工作区成员身份的 API key 与入口凭证随之吊销，正在运行的 Worker 不受影响。',
    enHint:
      "A user changed their own password: their other console sessions and every membership's API key and Handles were revoked; running Workers kept theirs.",
  },
  // Legacy 1248: `checkPassword` (`application/identity/users.ts`).
  'user.login_locked': {
    zh: '账户已锁定',
    en: 'Account locked',
    zhHint:
      '连续输错密码，这个账户暂时不能登录，到负载里写的时间自动解除；平台管理员重置密码可以提前解除。平台不知道是谁输的，所以没有操作人。',
    enHint:
      'Wrong passwords in a row locked this account until the time in the payload; a platform administrator resetting the password ends it sooner. Nobody is named: the platform does not know who typed them.',
  },
  'principal.user_rebound': {
    zh: '成员身份已转移',
    en: 'Membership moved',
    zhHint: '一个工作区成员身份被转到另一个用户账号。',
    enHint: 'A workspace membership moved to another user account.',
  },
  'platform.membership_restored': {
    zh: '成员身份恢复可用',
    en: 'Membership usable again',
    zhHint:
      '一个已停用用户被合并进启用的账号，它在这个工作区的成员身份随之恢复可用，由目标账号登录使用。',
    enHint:
      'A disabled user was merged into an active account, so its membership in this workspace is usable again, by the target account.',
  },
  'connector.entry_handles_revoked': {
    zh: '入口凭证已吊销',
    en: 'Entry Handles revoked',
    zhHint: '接入包变更后，相关工作区的入口凭证被吊销。',
    enHint: "A connector change revoked the affected workspaces' entry Handles.",
  },
  'connector.created': {
    zh: '接入包已新建',
    en: 'Connector created',
    zhHint: '新建门宿主实例时用了一个新的接入包名称，接入包随之建成平台预置。',
    enHint:
      'Creating a gate-host instance under a new connector name created that connector as a platform preset.',
  },
  'self_connection.entry_handles_revoked': {
    zh: '暂停或恢复后凭证已吊销',
    en: 'Entry Handles revoked on suspension',
    zhHint: '平台暂停或恢复一个自己接入的门后，该工作区的入口凭证被吊销，下一轮重新签发。',
    enHint:
      "Suspending or resuming a self-connected gate revoked that workspace's entry Handles; new ones come next turn.",
  },
  'gate_instance.created': {
    zh: '管理员提案新建门实例',
    en: 'Admin proposal created a gate instance',
    zhHint: '应用管理员提案的平台部分时新建了一个门宿主实例（未启用）。',
    enHint:
      "Applying an admin proposal's platform part created a gate-host instance (discovered, not enabled yet).",
  },
  'gate_instance.disabled': {
    zh: '撤销平台变更停用门实例',
    en: 'Platform change rollback disabled a gate instance',
    zhHint: '撤销平台变更时停用了它新建的一个门宿主实例；已启用它的工作区仍能调用。',
    enHint:
      'Rolling back a platform change disabled a gate-host instance it created; workspaces that enabled it keep calling it.',
  },
  'gate_instance.manifest_confirmed': {
    zh: '门清单已确认',
    en: 'Gate manifest confirmed',
    zhHint: '门实例待确认的新清单已生效。',
    enHint: "A gate instance's pending manifest took effect.",
  },
  'platform.llm_admin_token_issued': {
    zh: '模型管理令牌已签发',
    en: 'LLM admin token issued',
    zhHint: '为管理员签发了5分钟的模型管理令牌。',
    enHint: 'A 5-minute model administration token was issued.',
  },
  'platform.llm_provider_created': {
    zh: '模型供应商已添加',
    en: 'Model provider added',
    zhHint: '在模型代理里添加了一个供应商。',
    enHint: 'A provider was added to the model proxy.',
  },
  'platform.llm_provider_updated': {
    zh: '模型供应商已修改',
    en: 'Model provider updated',
    zhHint: '修改了一个模型供应商的配置。',
    enHint: "A model provider's settings were changed.",
  },
  'platform.llm_provider_deleted': {
    zh: '模型供应商已删除',
    en: 'Model provider deleted',
    zhHint: '从模型代理里删除了一个供应商。',
    enHint: 'A provider was removed from the model proxy.',
  },
  'platform.llm_provider_tested': {
    zh: '模型供应商已测试',
    en: 'Model provider tested',
    zhHint: '测试了一个模型供应商的连通性。',
    enHint: 'A model provider was tested.',
  },
  'platform.llm_provider_secret_set': {
    zh: '供应商密钥已设置',
    en: 'Provider key set',
    zhHint: '在控制台为模型供应商设置了密钥。',
    enHint: 'A key was set for a model provider from the console.',
  },
  'platform.llm_provider_secret_cleared': {
    zh: '供应商密钥已清除',
    en: 'Provider key cleared',
    zhHint: '清除了控制台为模型供应商设置的密钥。',
    enHint: "A model provider's console-set key was cleared.",
  },
  'platform.llm_provider_models_listed': {
    zh: '已读取供应商模型',
    en: 'Provider models listed',
    zhHint: '读取了一个供应商提供的模型清单。',
    enHint: "A provider's model list was read.",
  },
  'platform.llm_provider_models_probed': {
    zh: '已探测供应商模型',
    en: 'Provider models probed',
    zhHint: '逐个探测了供应商的模型是否可用。',
    enHint: "A provider's models were probed for availability.",
  },
  'platform.user_purged': {
    zh: '待激活用户已清除',
    en: 'Pending user purged',
    zhHint: '一个没有成员身份的待激活用户被删除。',
    enHint: 'A user awaiting activation with no membership was deleted.',
  },
  'platform.workspace_purged': {
    zh: '工作区已彻底清除',
    en: 'Workspace purged',
    zhHint: '一个已停用工作区的全部数据被删除。',
    enHint: "All of a disabled workspace's data was deleted.",
  },
  'cli.observations_compacted': {
    zh: '观测数据已压缩',
    en: 'Observations compacted',
    zhHint: '主机命令行压缩了历史观测数据。',
    enHint: 'The host CLI compacted old observations.',
  },
  'cli.workspace_created': {
    zh: '命令行创建工作区',
    en: 'Workspace created via CLI',
    zhHint: '主机命令行创建了一个工作区。',
    enHint: 'The host CLI created a workspace.',
  },
  'cli.principal_added': {
    zh: '命令行添加成员',
    en: 'Principal added via CLI',
    zhHint: '主机命令行向工作区添加了一个成员或服务账号。',
    enHint: 'The host CLI added a principal to a workspace.',
  },
  'cli.service_handle_issued': {
    zh: '命令行签发服务凭证',
    en: 'Service Handle issued via CLI',
    zhHint: '主机命令行为服务账号签发了凭证。',
    enHint: 'The host CLI issued a Handle for a service account.',
  },
  'cli.platform_admin_created': {
    zh: '命令行创建管理员',
    en: 'Admin created via CLI',
    zhHint: '主机命令行创建了一个平台管理员。',
    enHint: 'The host CLI created a platform administrator.',
  },
  'cli.password_set': {
    zh: '命令行设置密码',
    en: 'Password set via CLI',
    zhHint: '主机命令行为一个用户设置了密码。',
    enHint: "The host CLI set a user's password.",
  },
  // Legacy sweep (console batch, 2026-10-16): `application/platform/scrub-raw-secrets.ts`.
  'cli.raw_secrets_scrubbed': {
    zh: '命令行清除明文凭据',
    en: 'Raw secrets scrubbed via CLI',
    zhHint: '主机命令行把历史记录里的明文凭据替换成了掩码。',
    enHint: 'The host CLI masked raw secrets left in stored records.',
  },
};

/** Short label for a capability name or audit action, e.g. 列出平台模型 / List platform models.
 *  An unknown name comes back as itself. */
export function actionLabel(name: string, t: Translate): string {
  const copy = ownEntry(ACTION_COPY, name);
  return copy ? t(copy.zh, copy.en) : name;
}

/** What an audit record says was done. Two actions turn an account or a workspace off and on again;
 *  the status asked for is in the record, so it reads as the one of the two it was. */
export function recordActionLabel(
  record: { readonly action: string; readonly payload: unknown },
  t: Translate,
): string {
  const params = (record.payload as { readonly params?: { readonly status?: unknown } } | null)
    ?.params;
  const status = params?.status;
  if (status === 'active' || status === 'disabled') {
    const off = status === 'disabled';
    if (record.action === 'set_user_status') {
      return off ? t('停用用户', 'Disable user') : t('启用用户', 'Enable user');
    }
    if (record.action === 'set_workspace_status') {
      return off ? t('停用工作区', 'Disable workspace') : t('启用工作区', 'Enable workspace');
    }
  }
  return actionLabel(record.action, t);
}

/** One-line description of a capability name or audit action, or null when the table has none. */
export function actionHint(name: string, t: Translate): string | null {
  const copy = ownEntry(ACTION_COPY, name);
  return copy ? t(copy.zhHint, copy.enHint) : null;
}
