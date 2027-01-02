import {
  type CallRefusalReason,
  EVAL_SEAL_HOLD_THRESHOLD,
  EVAL_SEAL_HOLD_WINDOW_HOURS,
  type GateChangeRefusalRule,
  type GateLogRefusalRule,
  PRINCIPAL_REFUSAL_REASON_VALUES,
  type PrincipalRefusalReason,
  describeOutboundTargetRefusal,
  gateChangeRefusalRuleOf,
  gateLogRefusalRuleOf,
} from '@nexttime/shared';
import { adminAgentRefusalMessage } from './admin-agent.js';
import { attachmentErrorText, isAttachmentErrorCode, messageTooLargeText } from './attachments.js';
import { definitionReferenceRefusalOf, definitionReferenceText } from './definition-reference.js';
import { HttpError } from './http-client.js';
import { type Translate, sentenceGap } from './i18n.js';
import { LlmAdminError, llmAdminErrorMessage } from './llm-admin.js';
import { LocalizedError } from './localized-error.js';
import {
  ontologyLinkEndpointMessage,
  ontologyLinkEndpointOutsideRequiresMessage,
} from './ontology-link-ends.js';
import { ownEntry } from './own.js';
import { platformErrorMessage } from './platform-errors.js';
import { stepReferenceRefusalOf, stepReferenceText } from './step-reference.js';
import { RpcError, TurnAlreadyRunningError } from './ws-client.js';

/** Renders any thrown value as a user-facing string. `WsClient`'s `RpcError`/`TurnAlreadyRunningError`
 *  (lib/ws-client.ts) are both `Error` subclasses, so this covers them along with plain `Error`s
 *  and non-Error throws (e.g. a rejected promise from a fake in a test). */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A thrown value normalized for display: `code` is the kernel's stable wire code (HTTP
 * `error.code` from `interfaces/http/capability-route.ts`'s `mapCapabilityError`, or the JSON-RPC
 * code name from `interfaces/ws/rpc.ts`'s `WS_ERROR_CODES`; a member-management `conflict` that names
 * its reason in `details.reason` is shown under that reason), `title` a short human label for that
 * code, `message` the kernel's own text verbatim. The UI shows all three (`ErrorBanner`) so a
 * report from the field carries the identifier and not only prose.
 */
export interface ErrorDescription {
  readonly code: string;
  readonly title: string;
  readonly message: string;
}

/** Legacy 666: why the kernel's authorization refused a call (`@nexttime/shared`
 *  `CALL_REFUSAL_REASONS`) — the one wording of each, which a refused audit row shows
 *  (`AuditRefusedChip`). Keyed by the shared type, so a reason added there does not compile until
 *  it is worded here. */
const CALL_REFUSAL_REASON_TEXT: Readonly<
  Record<CallRefusalReason, { readonly zh: string; readonly en: string }>
> = {
  platform_scope: {
    zh: '这是平台层的操作，只有平台管理员能做',
    en: 'A platform operation: only a platform administrator may do it',
  },
  workspace_scope: {
    zh: '这是工作区里的操作，调用时没有选定工作区',
    en: 'A workspace operation, called with no workspace selected',
  },
  human_channel_only: {
    zh: '这一项只接受人直接调用（控制台或本人的 API key），经会话凭证来的调用都不行，包括智能体、Worker 和 MCP 客户端',
    en: 'Only a person’s own call may do this (the console or their API key), never one through a session credential — an agent, a Worker or an MCP client',
  },
  admin_agent_only: {
    zh: '这一项只给管理员智能体用',
    en: 'Only the admin agent may do this',
  },
  not_in_scope: {
    zh: '不在这个会话凭证被授予的能力范围内',
    en: 'Outside what this session credential was granted',
  },
  role: {
    zh: '这个人的角色够不上这项能力要求的角色',
    en: 'The person’s role is below what this capability needs',
  },
  auditor_read_only: {
    zh: '审计员只能读，这一项不在审计员能用的范围内',
    en: 'Auditors only read, and this is not one of the things they may use',
  },
  not_for_person: {
    zh: '这一项只能为成员做，这次调用不是为人做的',
    en: 'This can only be done for a person, and this call was made for something else',
  },
  not_fact_origin: {
    zh: '这条事实来自别的来源，只有人能作废或取代它；智能体、Worker 和服务账号只能收回自己来源的事实',
    en: 'The Fact came from another origin, and only a person may invalidate or supersede it; an agent, a Worker or a service account takes back only Facts of its own origin',
  },
};

/** A refused call's reason in the reader's language, or `null` for a value this table does not
 *  know (shown as the code it is instead). */
export function callRefusalReasonText(reason: string, t: Translate): string | null {
  const entry = ownEntry(CALL_REFUSAL_REASON_TEXT, reason);
  return entry ? t(entry.zh, entry.en) : null;
}

/** `PrincipalOperationRefusedError`'s reasons (kernel `application/gateway/members-handlers.ts`),
 *  read from the 409 `conflict`'s `details.reason` (`principalRefusalCode`). Keyed by the shared
 *  `PrincipalRefusalReason`, so a reason added there does not compile until it has a title and a
 *  next step here; spread into `CODE_TITLES`, `CODE_TITLES_ZH` and `ERROR_NEXT_STEPS` below. */
const PRINCIPAL_REFUSAL_TITLES: Readonly<Record<PrincipalRefusalReason, string>> = {
  last_owner: 'Last owner',
  self_disable: 'Cannot disable yourself',
  platform_managed: 'Managed by the platform',
  human_api_key: 'People sign in with a password',
  reserved_name: 'Name reserved',
  disabled: 'Removed or disabled',
  not_addable_back: 'Cannot be added back from here',
};

const PRINCIPAL_REFUSAL_TITLES_ZH: Readonly<Record<PrincipalRefusalReason, string>> = {
  last_owner: '最后一位有效的所有者',
  self_disable: '不能停用自己',
  platform_managed: '由平台管理',
  human_api_key: '成员用密码登录',
  reserved_name: '名称被保留',
  disabled: '已移出或停用',
  not_addable_back: '不能从这里加回来',
};

/** The platform plane's own `last_owner` / `self_disable` keep their `lib/platform-errors.ts` copy,
 *  which wins over these. */
const PRINCIPAL_REFUSAL_NEXT_STEPS: Readonly<
  Record<PrincipalRefusalReason, { readonly zh: string; readonly en: string }>
> = {
  last_owner: {
    zh: '工作区至少要保留一位由人担任的有效所有者（服务账号不算），这一步会让它一个都不剩，所以什么也没有改。先把另一位成员设为所有者，再来做这一步。',
    en: 'A workspace always keeps at least one active human owner, and this would leave it with none, so nothing changed. Make another member an owner first, then do this.',
  },
  self_disable: {
    zh: '不能停用你自己，什么也没有改。确实需要的话，请另一位所有者来停用。',
    en: 'You cannot disable yourself, so nothing changed. If it is really needed, ask another owner to do it.',
  },
  platform_managed: {
    zh: '这是平台自己管理的身份（智能体，或平台内部的服务账号），不能在工作区里改角色、停用、轮换密钥或签发凭证，什么也没有改。',
    en: 'This identity is managed by the platform (an agent, or one of the platform’s internal service accounts): its role, status, key and credentials cannot be changed from a workspace, and nothing changed.',
  },
  human_api_key: {
    zh: '这是一位成员，成员用密码登录，不签发 API key，什么也没有改。要给自动化程序用的 API key，请创建一个服务账号。',
    en: 'This is a person, and people sign in with a password rather than an API key, so nothing changed. For a key an automation can use, create a service account.',
  },
  reserved_name: {
    zh: '前后各带两个下划线的显示名留给平台内部的身份，什么也没有创建。换一个名字后重新创建。',
    en: 'Display names with two underscores at each end are reserved for the platform’s internal identities, so nothing was created. Choose another name and create it again.',
  },
  // How to come back depends on the kind of member, so the drawer says that part
  // (`PrincipalDetail`, which reads the member again on this refusal) — #1198 UX P3.
  // `set_principal_role` and `rotate_api_key` (legacy 734) both refuse a disabled member.
  disabled: {
    zh: '这个成员已被移出或停用，角色和 API key 都不能再改，什么也没有改。',
    en: 'This member was removed or disabled, so neither their role nor their API key can change, and nothing changed.',
  },
  not_addable_back: {
    zh: '这条成员资格已经不属于任何账号（这个人已经加回来，或者账号已合并、清除），什么也没有改。成员列表里没有这个人的话，用「添加成员」按登录名添加。',
    en: 'This membership no longer belongs to an account (the person was already added back, or the account was merged or purged), so nothing changed. If they are not in the list, add them by login with Add member.',
  },
};

/** JSON-RPC error code → the same stable name the HTTP transport uses for the equivalent failure
 *  (`interfaces/ws/rpc.ts` `WS_ERROR_CODES`; the HTTP names come from `mapCapabilityError`). */
const RPC_CODE_NAMES: Readonly<Record<number, string>> = {
  [-32700]: 'parse_error',
  [-32600]: 'invalid_request',
  [-32601]: 'not_found',
  [-32602]: 'invalid_params',
  [-32603]: 'internal_error',
  [-32001]: 'unauthorized',
  [-32002]: 'forbidden',
  [-32003]: 'not_implemented',
  [-32004]: 'not_found',
  [-32010]: 'turn_already_running',
  [-32011]: 'illegal_transition',
  [-32012]: 'quota_exceeded',
  [-32013]: 'attenuation_denied',
  // `UPSTREAM_ERROR` stands for HTTP's `gatekeeper_error` / `gatekeeper_timeout` /
  // `manifest_fetch_failed` (and, legacy 700, 424 `target_refused`) together; `upstreamCodeName`
  // tells them apart by the kernel's message, and this is its fallback (the one whose copy fits
  // all of them).
  [-32014]: 'gatekeeper_error',
  [-32015]: 'service_unavailable',
  [-32016]: 'worker_definition_not_enabled',
  // Legacy 320 (UX acceptance of #602): the composer's own path for text holding U+0000.
  [-32017]: 'unstorable_text',
  [-32018]: 'evaluation_content_withheld',
  // S10 E3-2c: the person's agents are paused by the evaluation seal (the chat composer's path).
  [-32019]: 'evaluation_probe_hold',
  // Legacy 673: the same `send_chat_message` idempotency key with different text.
  [-32020]: 'idempotency_key_reused',
  // Client-side only (lib/ws-client.ts `RPC_TIMEOUT_CODE`, C5): the kernel never answered.
  [-32000]: 'timeout',
};

export const CODE_TITLES: Readonly<Record<string, string>> = {
  unauthorized: 'Not signed in',
  locked: 'Too many wrong passwords',
  forbidden: 'Not permitted',
  not_found: 'Not found',
  invalid_params: 'Invalid request',
  invalid_request: 'Invalid request',
  parse_error: 'Malformed message',
  not_implemented: 'Not implemented on this kernel',
  illegal_transition: 'State has changed',
  turn_already_running: 'A turn is already running',
  idempotency_key_reused: 'Not the message first sent',
  gatekeeper_timeout: 'Gate timed out',
  gatekeeper_error: 'Gate returned an error',
  target_refused: 'Gate address not allowed',
  manifest_fetch_failed: 'Manifest fetch failed',
  meta_ontology_write_forbidden: 'Not permitted',
  attenuation_denied: 'Not permitted',
  // D-24: someone else proposed this row — only its proposer or the owner may publish/deprecate.
  not_proposer: 'Not the proposer',
  not_published: 'Not published',
  invalid_step_reference: 'Invalid reference',
  unresolved_references: 'Names what is not there',
  unknown_quota_key: 'Unknown quota key',
  // S11 P1 / P1-B: the ChangePlan core's refusals (module installs, install record rollback).
  change_confirmation_required: 'Needs confirming item by item',
  change_plan_changed: 'Changed since you looked',
  change_segment_not_found: 'Install record not found',
  change_segment_rolled_back: 'Already rolled back',
  change_rollback_conflict: 'Cannot be rolled back now',
  // S11 P1-E: verifying an install record.
  change_segment_superseded: 'A later install record is in effect',
  change_verification_cooldown: 'Verified just now',
  // S11 AA4a: an owner reviewing an admin proposal's segment (能力目录 · 管理员提案).
  admin_proposal_segment_not_found: 'Admin proposal not found',
  admin_proposal_segment_not_open: 'Already decided',
  admin_proposal_segment_blocked: 'Cannot be applied here yet',
  admin_proposal_segment_unchanged: 'Nothing to apply',
  platform_segment_not_applied: 'Waiting for the platform',
  platform_segment_changed: 'Changed on the platform',
  admin_proposal_not_found: 'Admin proposal not found',
  admin_proposal_not_open: 'Nothing left to withdraw',
  // S11 AA5d-3: `export_admin_proposal_pack` refused (the dialog lists `details.problems`).
  admin_proposal_pack_not_exportable: 'Cannot be exported as a pack',
  platform_change_segment_not_found: 'Platform change record not found',
  platform_change_drifted: 'Changed since it was applied',
  dependent_segments_applied: 'Workspaces depend on it',
  platform_change_segment_rolled_back: 'Already rolled back',
  // S11 AA4c-3: the admin agent and its targets.
  admin_agent_refused: 'The admin agent cannot start here',
  admin_proposal_target_no_longer_chosen: 'No longer among the targets',
  // S11 AA5g-2: a segment asking for a pack install, and an install answering one.
  admin_proposal_segment_is_pack_install: 'Installed from its pack',
  admin_proposal_pack_mismatch: 'Not the pack version it asks for',
  admin_role_not_stored: 'Administrator role not stored',
  // S11 GO5c: the requester already has as many goals waiting to be confirmed as one may.
  proposed_goal_limit: 'Too many goals waiting',
  quota_exceeded: 'Quota exceeded',
  internal_error: 'Kernel error',
  network: 'Network error',
  invalid_response: 'Unexpected response',
  connection_closed: 'Connection closed',
  timeout: 'No answer from the kernel',
  service_unavailable: 'Service unavailable',
  conflict: 'Conflicts with existing data',
  workspace_required: 'No workspace selected',
  csrf_header_required: 'This page is out of date',
  password_change_required: 'Change your password first',
  chat_archived: 'Chat archived',
  chat_not_found: 'Chat not found',
  turn_not_found: 'Turn not found',
  no_active_turn: 'Nothing is running',
  operation_refused: 'The gate refused this call',
  invalid_input: 'Check the input',
  gate_host_error: 'Gate host error',
  connection_target_refused: 'Address not allowed',
  endpoint_already_connected: 'Already connected',
  self_connection_suspended: 'Suspended by the platform',
  // C-011: an owner detached the system from the workspace (`detach_gatekeeper`).
  gatekeeper_detached: 'Disconnected',
  gatekeeper_not_detached: 'Not disconnected',
  gatekeeper_name_mismatch: 'Name does not match',
  gatekeeper_detach_preview_changed: 'Impact changed',
  // Legacy 701: moving a self-connected gate to a new address.
  connection_secret_in_use: 'Connection secret already used',
  // Legacy 711: a secret serves one connection or one move, within 24 hours of minting it.
  connection_secret_expired: 'Connection secret expired',
  gate_address_unchanged: 'Same address',
  gatekeeper_not_self_connected: 'Not a self-connected gate',
  gate_address_preview_changed: 'Preview out of date',
  gate_address_manifest_mismatch: 'New host runs something else',
  gate_address_change_pending: 'A change is already proposed',
  gate_address_change_decided: 'Already decided',
  gate_address_change_expired: 'Proposal expired',
  gate_address_change_blocked: 'Requests still in flight',
  gate_address_change_not_found: 'Proposal not found',
  gate_address_changed: 'The gate moved',
  credentials_in_observe_params: 'Credentials in the parameters',
  credentials_in_text: 'Credentials in the text',
  redacted_text_submitted: 'Masked text sent back',
  evaluation_content_withheld: 'Reserved for evaluation',
  evaluation_probe_hold: 'Agents paused',
  credentials_in_connection_params: 'Credentials in the address',
  operation_definition_mismatch: 'The gate runs another definition',
  operation_definition_unavailable: 'No approved definition',
  gate_owned_params: 'Declares parameters the gate sets',
  unknown_operation: 'This gate has no such operation',
  invalid_operation_name: 'Operation name not allowed',
  invalid_ontology_name: 'Ontology name not allowed',
  unstorable_text: 'Text holds a character that cannot be stored',
  gate_unreachable: 'Not sent: the gate could not be reached',
  apply_not_received: 'Did not run: the gate has no record of it running',
  outcome_unknown: 'Outcome unknown',
  worker_definition_not_enabled: 'Worker not enabled for your agent',
  endpoint_is_platform_gate: 'A platform gate is at this address',
  connector_not_self_serve: 'Cannot be connected by a workspace',
  module_not_found: 'No such module',
  pack_not_found: 'No such pack',
  pack_dependency_unmet: 'Install the packs it builds on first',
  eval_suite_name_taken: 'Name taken',
  fixture_gate_in_use: 'Cases still use this gate',
  not_a_draft: 'No longer a draft',
  invalid_scope: 'Scope not allowed',
  service_principal_required: 'Not an active service account',
  ontology_violation: 'The ontology does not allow this link',
  source_identity_conflict: 'Source name taken',
  image_not_allowed: 'Image not allowed',
  runtime_image_incompatible: 'Image older than this release',
  image_not_in_inventory: 'Image not built',
  runtime_unreachable: 'Runtime unreachable',
  no_previous_settings_version: 'Nothing to roll back to',
  depth_exceeded: 'Delegation too deep',
  concurrency_exceeded: 'Too many running at once',
  daily_cost_exceeded: 'Daily cost budget reached',
  evaluation_budget_exhausted: 'Evaluation budget spent',
  evaluation_budget_insufficient: 'Not enough evaluation budget',
  draft_check_failed: 'The draft did not pass the check',
  draft_evaluating: 'The draft is being evaluated',
  evaluation_changed: 'The evaluation evidence changed',
  evaluation_review_required: 'Failures to acknowledge first',
  // C-005: a message's files (`send_chat_message.attachmentIds`), over WS by their coded message.
  too_many_files: 'Too many files',
  too_large: 'Files too large',
  attachment_not_ready: 'A file is not ready',
  attachment_removed: 'File removed',
  attachment_already_sent: 'File already sent',
  // `PrincipalOperationRefusedError`'s reasons (`principalRefusalCode`); `last_owner` and
  // `self_disable` are platform-plane codes too.
  ...PRINCIPAL_REFUSAL_TITLES,
  unknown: 'Error',
};

/** zh half of `CODE_TITLES`, keyed the same way (add a code to both). */
export const CODE_TITLES_ZH: Readonly<Record<string, string>> = {
  unauthorized: '未登录或登录已失效',
  locked: '连续输错密码太多次',
  forbidden: '没有权限',
  not_found: '找不到',
  invalid_params: '请求参数不正确',
  invalid_request: '请求不正确',
  parse_error: '消息格式错误',
  not_implemented: '当前内核尚未支持',
  illegal_transition: '状态已变化',
  turn_already_running: '已有一轮对话在运行',
  idempotency_key_reused: '和第一次发出的消息不一样',
  gatekeeper_timeout: '门响应超时',
  gatekeeper_error: '门返回了错误',
  target_refused: '门的地址不允许调用',
  manifest_fetch_failed: '拉取清单失败',
  meta_ontology_write_forbidden: '没有权限',
  attenuation_denied: '没有权限',
  not_proposer: '不是提议人',
  not_published: '尚未发布',
  invalid_step_reference: '引用无效',
  unresolved_references: '引用了不存在的东西',
  unknown_quota_key: '未知的配额项',
  change_confirmation_required: '需要逐项确认',
  change_plan_changed: '在你查看之后有了变化',
  change_segment_not_found: '找不到这条安装记录',
  change_segment_rolled_back: '已经撤销过了',
  change_rollback_conflict: '现在不能撤销',
  change_segment_superseded: '有更新的安装记录在生效',
  change_verification_cooldown: '刚核验过',
  admin_proposal_segment_not_found: '找不到这份管理员提案',
  admin_proposal_segment_not_open: '已经有了决定',
  admin_proposal_segment_blocked: '现在还不能在这里应用',
  admin_proposal_segment_unchanged: '没有要应用的内容',
  platform_segment_not_applied: '要等平台先应用',
  platform_segment_changed: '平台上已经改过',
  admin_proposal_not_found: '找不到这份管理员提案',
  admin_proposal_not_open: '没有可撤回的部分',
  admin_proposal_pack_not_exportable: '不能导出成能力包',
  platform_change_segment_not_found: '找不到这条平台变更记录',
  platform_change_drifted: '应用之后被改过',
  dependent_segments_applied: '有工作区依赖它',
  platform_change_segment_rolled_back: '已经撤销过了',
  admin_agent_refused: '管理员智能体不能在这里开始',
  admin_proposal_target_no_longer_chosen: '已不在目标工作区里',
  admin_proposal_segment_is_pack_install: '要从能力包安装',
  admin_proposal_pack_mismatch: '和提案请求的能力包版本不一致',
  admin_role_not_stored: '平台管理员身份没有存进平台',
  proposed_goal_limit: '等待确认的目标太多',
  quota_exceeded: '超出配额',
  internal_error: '内核出错',
  network: '网络错误',
  invalid_response: '返回内容无法识别',
  connection_closed: '连接已断开',
  timeout: '没有收到内核的答复',
  service_unavailable: '服务暂时不可用',
  conflict: '和现有数据冲突',
  workspace_required: '还没有选择工作区',
  csrf_header_required: '页面已过期',
  password_change_required: '需要先修改密码',
  chat_archived: '对话已归档',
  chat_not_found: '找不到这段对话',
  turn_not_found: '找不到这一轮对话',
  no_active_turn: '没有正在运行的一轮',
  operation_refused: '门拒绝了这次调用',
  invalid_input: '请检查输入',
  gate_host_error: '门宿主没有完成这次写入',
  connection_target_refused: '这个地址不允许接入',
  endpoint_already_connected: '这个地址已经接入',
  self_connection_suspended: '已被平台暂停',
  // C-011: an owner detached the system from the workspace (`detach_gatekeeper`).
  gatekeeper_detached: '系统已断开',
  gatekeeper_not_detached: '系统没有断开',
  gatekeeper_name_mismatch: '名称对不上',
  gatekeeper_detach_preview_changed: '影响范围变了',
  // Legacy 701: moving a self-connected gate to a new address.
  connection_secret_in_use: '连接密钥已经用过',
  // Legacy 711: a secret serves one connection or one move, within 24 hours of minting it.
  connection_secret_expired: '连接密钥已经过期',
  gate_address_unchanged: '地址没有变',
  gatekeeper_not_self_connected: '不是工作区自己接入的门',
  gate_address_preview_changed: '预览已经过时',
  gate_address_manifest_mismatch: '新主机的接口清单不一致',
  gate_address_change_pending: '已有待批准的更换申请',
  gate_address_change_decided: '申请已经有结果',
  gate_address_change_expired: '申请已过期',
  gate_address_change_blocked: '还有请求没有结束',
  gate_address_change_not_found: '找不到这个申请',
  gate_address_changed: '门已经换了地址',
  credentials_in_observe_params: '参数里带了凭据',
  credentials_in_text: '文字里带了凭据',
  redacted_text_submitted: '文字里还留着遮蔽标记',
  evaluation_content_withheld: '含评测保留的内容',
  evaluation_probe_hold: '智能体已暂停',
  credentials_in_connection_params: '地址里带了凭据',
  operation_definition_mismatch: '门运行的定义和批准的不一样',
  operation_definition_unavailable: '没有批准过的定义',
  gate_owned_params: '声明了门自己设置的参数',
  unknown_operation: '这个门上没有这个动作',
  invalid_operation_name: '动作名不合规',
  invalid_ontology_name: '本体里的名字不合规',
  unstorable_text: '文字里有存不了的字符',
  gate_unreachable: '没发出：连不上门',
  apply_not_received: '没执行：门上没有执行记录',
  outcome_unknown: '结果不明',
  worker_definition_not_enabled: '这个 Worker 没有对你的智能体启用',
  endpoint_is_platform_gate: '这个地址是平台提供的门',
  connector_not_self_serve: '这类系统不能由工作区自行接入',
  module_not_found: '找不到这个模块',
  pack_not_found: '找不到这个能力包',
  pack_dependency_unmet: '要先装好它依赖的能力包',
  eval_suite_name_taken: '名字已被占用',
  fixture_gate_in_use: '还有用例在用这个门',
  not_a_draft: '已经不是草稿',
  invalid_scope: '权限范围无效',
  service_principal_required: '不是启用中的服务账号',
  ontology_violation: '本体不允许这条关系',
  source_identity_conflict: '来源名称已被占用',
  image_not_allowed: '镜像不在允许列表里',
  runtime_image_incompatible: '镜像早于本版',
  image_not_in_inventory: '镜像还没有构建',
  runtime_unreachable: '连不上运行层',
  no_previous_settings_version: '没有可回滚的版本',
  depth_exceeded: '派生链太深',
  concurrency_exceeded: '同时运行的任务太多',
  daily_cost_exceeded: '今日成本已达上限',
  evaluation_budget_exhausted: '本月评测预算已用完',
  evaluation_budget_insufficient: '评测预算不够',
  draft_check_failed: '草稿没有通过检查',
  draft_evaluating: '草稿正在评测',
  evaluation_changed: '评测证据变了',
  evaluation_review_required: '有失败要先逐条确认',
  too_many_files: '文件太多',
  too_large: '文件太大',
  attachment_not_ready: '有文件还没就绪',
  attachment_removed: '文件已经移除',
  attachment_already_sent: '文件已经发过',
  ...PRINCIPAL_REFUSAL_TITLES_ZH,
  unknown: '出错了',
};

/** Which character an `unstorable_text` refusal is about (`@nexttime/shared`
 *  `UnstorableCharacter`): U+0000, or — legacy 837 — half of a surrogate pair. */
export type UnstorableCharacterKind = 'nul' | 'lone_surrogate';

/** Legacy 320 (UX acceptance of #602): the shared part of the `unstorable_text` note, after the
 *  place it names. U+0000 cannot be seen, so "remove the character" alone cannot be followed: the
 *  note says where it usually comes from and two ways to get rid of it. Legacy 849: half of a
 *  surrogate pair (an emoji cut in two) reads as what it is, with its own way out. */
const UNSTORABLE_TEXT_WHAT: Readonly<
  Record<UnstorableCharacterKind, { readonly zh: string; readonly en: string }>
> = {
  nul: {
    zh: '有看不见的 U+0000（空字符），系统存不了它',
    en: 'holds invisible U+0000 (null) characters, which the system cannot store',
  },
  lone_surrogate: {
    zh: '有半个字符（比如被切开的 emoji），系统存不了它',
    en: 'holds half a character (such as an emoji cut in two), which the system cannot store',
  },
};
const UNSTORABLE_TEXT_FIX: Readonly<
  Record<UnstorableCharacterKind, { readonly zh: string; readonly en: string }>
> = {
  nul: {
    zh: '它通常来自粘贴的日志、终端输出或二进制内容：删掉粘贴进来的那一段重新输入，或先粘贴到纯文本编辑器里再复制过来',
    en: 'It usually comes from pasted logs, terminal output or binary content: delete the pasted part and type it again, or paste it into a plain-text editor first and copy it from there',
  },
  lone_surrogate: {
    zh: '它通常来自在 emoji 中间截断的文字：把这个残缺的字符删掉，或换成完整的字符',
    en: 'It usually comes from text cut in the middle of an emoji: delete the broken character, or put the whole character back',
  },
};
function unstorableTextStep(character: UnstorableCharacterKind): {
  readonly zh: string;
  readonly en: string;
} {
  const what = UNSTORABLE_TEXT_WHAT[character];
  const fix = UNSTORABLE_TEXT_FIX[character];
  return {
    zh: `${what.zh}，所以这次什么也没有写入。${fix.zh}，然后重新提交。如果是智能体的调用，它一般会改好后重新发起，不需要你处理。`,
    en: `${what.en}, so nothing was written. ${fix.en}, then send it again. If this was an agent’s call, it usually fixes it and calls again, and nothing needs you.`,
  };
}
/** Legacy 849: the note when nothing says which character — the error-code fallback. */
const UNSTORABLE_TEXT_ANY_STEP = {
  zh: '有系统存不了的字符（看不见的 U+0000 空字符，或被切开的半个 emoji），所以这次什么也没有写入。删掉粘贴或截断出来的那一段重新输入，然后重新提交。如果是智能体的调用，它一般会改好后重新发起，不需要你处理。',
  en: 'holds a character the system cannot store (an invisible U+0000 null, or half of an emoji cut in two), so nothing was written. Delete the pasted or cut-off part and type it again, then send it again. If this was an agent’s call, it usually fixes it and calls again, and nothing needs you.',
} as const;

/** Legacy 334 (UX review of #605, P3-2): the note as the chat composer shows it. The person typed
 *  the message themselves, so it names the message, not the wire param `text`, and drops the
 *  sentence about an agent's call — nobody but them sent it. */
export function composerUnstorableTextStep(
  t: Translate,
  canStrip = false,
  character: UnstorableCharacterKind = 'nul',
): string {
  const what = UNSTORABLE_TEXT_WHAT[character];
  // Legacy 335 (UX review of #605, P3-3): while the draft still holds the character, the banner
  // offers to remove it (`composerRemoveUnstorableLabel`), so the note points at that instead of
  // the manual workarounds.
  if (canStrip) {
    const label = composerRemoveUnstorableLabel(t, character);
    return t(
      `消息内容里${what.zh}，所以这条消息没有发出。点「${label}」把它去掉，检查一遍后重新发送。`,
      `The message ${what.en}, so it was not sent. Choose “${label}” to take it out, check the message, then send it again.`,
    );
  }
  const fix = UNSTORABLE_TEXT_FIX[character];
  return t(
    `消息内容里${what.zh}，所以这条消息没有发出。${fix.zh}，然后重新发送。`,
    `The message ${what.en}, so it was not sent. ${fix.en}, then send it again.`,
  );
}

/** Legacy 849: the composer's remove button, by what it takes out. */
export function composerRemoveUnstorableLabel(
  t: Translate,
  character: UnstorableCharacterKind,
): string {
  return character === 'nul'
    ? t('移除看不见的字符', 'Remove invisible characters')
    : t('移除残缺的字符', 'Remove broken characters');
}

/** Legacy 673: a send that got no answer (timed out, or its connection closed while it was out),
 *  as the chat composer shows it. It may have run, so the next step is to look, not to retry;
 *  「再发一次」 is offered while the box still holds the same text, which reuses the send's key. */
export function composerUncertainSendStep(t: Translate, canResend: boolean): string {
  if (canResend) {
    return t(
      '没有收到平台的答复，这条消息可能已经发出，也可能没有。连接恢复后看看对话里有没有它：出现了，这条提示和草稿会自己收起；没有出现，点「再发一次」，它不会发成两条。',
      'No answer came back, so the message may or may not have gone out. Once the connection is back, look for it in the chat: if it is there, this note and the draft go by themselves; if not, choose “Send again” — it cannot go out twice.',
    );
  }
  return t(
    '没有收到平台的答复，上一条消息可能已经发出，也可能没有。连接恢复后看看对话里有没有它：出现了，这条提示会自己收起。框里的文字改过了，再发送就是一条新消息。',
    'No answer came back, so the last message may or may not have gone out. Once the connection is back, look for it in the chat: if it is there, this note goes by itself. The text in the box has changed, so sending it now sends a new message.',
  );
}

/** S10 E3-1c (UX acceptance of #813, P3): the evaluation seal's refusal as the chat composer shows
 *  it. It stops a message only at the entry agent's Turn, so it names the message and nothing
 *  else — not a Worker, not the audit log. */
export function composerEvaluationContentStep(t: Translate): string {
  return t(
    '消息里有评测用例集留作测试的部分，任何智能体都不能读到，所以这条消息没有发出，也没有保存。去掉那一段再试。',
    'The message holds text an evaluation suite keeps for testing, which no agent may read, so it was neither sent nor saved. Remove that part and try again.',
  );
}

/** S10 E3-2c (legacy 514): the evaluation seal's pause as the chat composer shows it — the person's
 *  own agents are paused, so the message was not sent. Never says which refusals opened it. */
export function composerProbeHoldStep(t: Translate): string {
  return t(
    `你名下的智能体已被评测防泄漏暂停（${EVAL_SEAL_HOLD_WINDOW_HOURS} 小时内 ${EVAL_SEAL_HOLD_THRESHOLD} 次被拦下评测保留的内容），这条消息没有发出，也没有保存。工作区所有者在「评测」查看并解除后，才能继续对话。`,
    `Your agents are paused by the evaluation seal (content reserved for evaluation was stopped on its way to them ${EVAL_SEAL_HOLD_THRESHOLD} times within ${EVAL_SEAL_HOLD_WINDOW_HOURS} hours), so the message was neither sent nor saved. You can chat again once a workspace owner reviews and releases the pause under Evaluation.`,
  );
}

/** Where the kernel's `unstorable_text` message (`@nexttime/shared` `UnstorableTextError`) says
 *  the character is: `the text at params "title" holds U+0000` names a value, `the key at …` a key.
 *  The quotes may arrive escaped (`\"`), when the message sits inside a tool result shown as
 *  JSON. A message naming no field (the whole params were one string) matches nothing. Legacy 849:
 *  the character is U+0000 or `an unpaired surrogate` (`unstorableCharacterName`). */
const UNSTORABLE_TEXT_PLACE =
  /\bthe (key|text) at [^"\\]*\\?"(.+?)\\?" holds (?:U\+0000|an unpaired surrogate)/;

/** Legacy 849: which character the message names — `undefined` when it names neither. */
export function unstorableCharacterOf(text: string): UnstorableCharacterKind | undefined {
  if (/\bholds U\+0000/.test(text)) return 'nul';
  if (/\bholds an unpaired surrogate\b/.test(text)) return 'lone_surrogate';
  return undefined;
}

/** The `unstorable_text` note for `text` (the kernel's message, or a tool result carrying it),
 *  naming the field or key it is in when the message says, and what the character is (both kinds
 *  in one sentence when it names neither). */
export function unstorableTextNextStep(text: string, t: Translate): string {
  const character = unstorableCharacterOf(text);
  const step = character === undefined ? UNSTORABLE_TEXT_ANY_STEP : unstorableTextStep(character);
  const place = UNSTORABLE_TEXT_PLACE.exec(text);
  if (!place) return t(`提交的文字里${step.zh}`, `The text sent ${step.en}`);
  const [, kind, path] = place;
  return kind === 'key'
    ? t(`键名「${path}」里${step.zh}`, `The key "${path}" ${step.en}`)
    : t(`字段「${path}」里${step.zh}`, `The field "${path}" ${step.en}`);
}

/**
 * Console audit P1-1: what to do next, per stable code — the line an error banner shows as its
 * body when no page or `lib/platform-errors.ts` copy is more specific. The kernel's own text is
 * not the body any more (it is often English, names a capability, or describes the check rather
 * than the fix); it moves into the banner's 「技术细节」 disclosure with the raw code.
 *
 * Gate-side codes (`operation_refused`, `operation_definition_mismatch`, …) reach the console with
 * the gate's own code (the kernel passes a gate's refusal through instead of 502
 * `gatekeeper_error`). `operation_definition_unavailable` is both: since legacy 220 the kernel
 * answers it as 409 when an Operation's stored definition does not parse (`observe_operation`,
 * `request_action`) — what its entry below says — and it also starts an ActionRequest's failure
 * reason, read from a tool row by `gateReasonNextStep` below, which tells that case from a request
 * made while the Operation was not published (legacy 848).
 */
export const ERROR_NEXT_STEPS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  unauthorized: { zh: '请重新登录后再试。', en: 'Sign in again, then retry.' },
  // Changing one's own password, signed in. The sign-in page never shows this one: it says the same
  // for a lock as for a wrong password (`LoginPage`).
  locked: {
    zh: '当前密码连续输错多次，暂时不能再试，这期间输对了也不行。请过几分钟再来；忘了当前密码，需要平台管理员重置。',
    en: 'The current password was wrong several times in a row, so it cannot be tried for a few minutes, not even the right one. Come back in a few minutes; if you forgot it, a platform administrator can reset it.',
  },
  forbidden: {
    zh: '你当前的角色不能做这件事。确实要做，需要工作区所有者或平台管理员处理。',
    en: 'Your role cannot do this. If it is needed, a workspace owner or a platform administrator does it.',
  },
  meta_ontology_write_forbidden: {
    zh: '平台内置的本体类型由平台维护，不能在这里修改。',
    en: 'The built-in ontology types are maintained by the platform and cannot be changed here.',
  },
  attenuation_denied: {
    zh: '申请的权限超出了你自己拥有的范围。缩小范围后再试。',
    en: 'The requested access exceeds what you hold yourself. Narrow it and retry.',
  },
  workspace_required: {
    zh: '先选择一个工作区，再重试。',
    en: 'Pick a workspace first, then retry.',
  },
  csrf_header_required: { zh: '刷新页面后再试。', en: 'Reload the page, then retry.' },
  password_change_required: {
    zh: '先修改临时密码，再继续。',
    en: 'Change your temporary password first.',
  },
  not_found: {
    zh: '它可能已被删除或改名。刷新后再试。',
    en: 'It may have been deleted or renamed. Refresh and retry.',
  },
  chat_not_found: {
    zh: '这段对话可能已被删除。回到对话列表重新打开。',
    en: 'This chat may have been deleted. Reopen it from the chat list.',
  },
  turn_not_found: {
    zh: '这一轮可能已被删除。刷新对话后再看。',
    en: 'This turn may have been deleted. Refresh the chat.',
  },
  chat_archived: {
    zh: '这段对话已归档，新开一段对话继续。',
    en: 'This chat is archived. Start a new chat to continue.',
  },
  no_active_turn: {
    zh: '这一轮已经结束，不需要再停止。',
    en: 'The turn has already finished; there is nothing to stop.',
  },
  turn_already_running: {
    zh: '等当前这一轮结束，或先停止它。',
    en: 'Wait for the current turn to finish, or stop it first.',
  },
  // Legacy 673: only a console fault reaches this — editing a draft gives it a new key.
  idempotency_key_reused: {
    zh: '这条消息改过了，平台没有把它当成第一次那条重发，什么也没有写。再按一次发送，它会作为一条新消息发出。',
    en: 'This message was edited, so the platform did not take it as a second try of the first one and wrote nothing. Send it again and it goes as a new message.',
  },
  invalid_params: {
    zh: '提交的内容有不符合要求的地方。按「技术细节」里的说明修改后重试。',
    en: 'Something in the request does not meet the requirements. Fix it as the technical details say, then retry.',
  },
  invalid_request: {
    zh: '提交的内容有不符合要求的地方。按「技术细节」里的说明修改后重试。',
    en: 'Something in the request does not meet the requirements. Fix it as the technical details say, then retry.',
  },
  parse_error: { zh: '刷新页面后再试。', en: 'Reload the page, then retry.' },
  not_implemented: {
    zh: '当前的平台版本还不支持这个操作，升级平台后再用。',
    en: 'This platform version does not support this yet. Upgrade the platform to use it.',
  },
  illegal_transition: {
    zh: '它的状态已经变了，可能有人刚处理过。刷新后查看最新状态。',
    en: 'Its state has changed, probably because someone just acted on it. Refresh to see the latest.',
  },
  conflict: {
    zh: '和现有数据冲突，可能有人刚改过。刷新后再试。',
    en: 'This conflicts with existing data, probably a recent change. Refresh and retry.',
  },
  gatekeeper_timeout: {
    zh: '目标系统没有及时响应。稍后重试；反复出现时，请检查这个门实例的状态。',
    en: 'The target system did not answer in time. Retry later; if it keeps happening, check this gate instance.',
  },
  gatekeeper_error: {
    zh: '目标系统返回了错误。展开「技术细节」查看原因；反复出现时，请检查这个门实例的状态。',
    en: 'The target system returned an error. See the technical details; if it keeps happening, check this gate instance.',
  },
  // Legacy 700: a call not sent because the gate's own endpoint is not an allowed target. The usual
  // case since legacy 413 — `http://` to the public internet — has its own copy
  // (`targetRefusedMessage`); this is every other rule's.
  // Never "ask for the allow list": it skips every check and matches by suffix (review #501).
  target_refused: {
    zh: '这个门的地址不是平台允许调用的目标（指向平台自己的网络或本机，或者无法解析），调用没有发出。工作区所有者要在「系统与授权」用门可达的地址重新接入它；门只能跑在平台网络上时，需要平台管理员把它做成平台提供的门。',
    en: 'This gate’s address is not a target the platform calls (it points into the platform’s own networks or the local host, or does not resolve), so nothing was sent. A workspace owner connects the gate again at a reachable address under Systems & access; if the gate can only run on the platform’s network, a platform admin can make it a platform-provided gate.',
  },
  manifest_fetch_failed: {
    zh: '拿不到接口清单。确认清单地址能访问，再重新导入。',
    en: 'The interface manifest could not be fetched. Check the manifest address is reachable, then import again.',
  },
  // Any refusal of a gate's own; the ones the console can tell apart have their own copy
  // (`operationRefusedStep`).
  operation_refused: {
    zh: '门拒绝了这次调用，什么都没有执行，原样重试会得到同样的结果。先看门给出的原因，按它处理后再重新发起。',
    en: 'The gate refused this call and nothing ran; asking again unchanged gets the same answer. Read the reason the gate gave and deal with it, then request it again.',
  },
  connection_target_refused: {
    zh: '这个地址不能接入：它指向平台内部网络、主机名解析不出来，或是用 http:// 连公网地址。换成外部系统的最终地址（不经过跳转），公网地址用 https://。',
    en: 'This address cannot be connected: it points into the platform network, its host name does not resolve, or it uses http:// to a public internet address. Use the external system’s final address (no redirect), and https:// for a public one.',
  },
  // C-011: what reaches a system an owner disconnected, and the disconnect's own refusals.
  gatekeeper_detached: {
    zh: '工作区已断开这个系统，什么都没有执行。要再用它，需要工作区所有者在「系统与授权」里重新接回。',
    en: 'This workspace disconnected the system, so nothing ran. To use it again, a workspace owner reconnects it under Systems & access.',
  },
  gatekeeper_not_detached: {
    zh: '这个系统现在没有断开，可能有人刚接回它。刷新后查看最新状态。',
    en: 'The system is not disconnected now; someone may have just reconnected it. Refresh to see the latest.',
  },
  gatekeeper_name_mismatch: {
    zh: '键入的名称和这个系统的名称不一样，什么都没有改。',
    en: 'The name typed is not this system’s name, so nothing was changed.',
  },
  gatekeeper_detach_preview_changed: {
    zh: '你看过之后，用到这个系统的授权、任务或流程变了，所以没有断开。重新看一遍影响范围再确认。',
    en: 'The grants, tasks or procedures that use this system changed since you looked, so it was not disconnected. Look at the impact again, then confirm.',
  },
  // Legacy 701: moving a self-connected gate to a new address (`*_gate_address_change`), and a
  // request refused because its gate moved since it was made (`gate_address_changed`, I-GA3).
  connection_secret_in_use: {
    zh: '这个连接密钥已经用过：接入过一个门（哪怕那个门后来换了密钥），或已经用于一次更换地址的申请。每个连接、每次更换都用自己的密钥：「直接注册门」里点「生成新的连接密钥」，换地址时关掉「更换地址」再打开，就有一把新的；把它放进门的 GATE_KERNEL_TOKEN_FILE 并重启门，再试。',
    en: 'This connection secret was already used: it connected a gate (even one that has had its secret replaced since), or served a proposal to move a gate. Every connection and every move gets its own: in “Register a gate directly” select “Generate a new connection secret”, or close “Move to a new address” and open it again, for a new one; put it in the gate’s GATE_KERNEL_TOKEN_FILE, restart the gate, and try again.',
  },
  // Legacy 711.
  connection_secret_expired: {
    zh: '这个连接密钥已经过期：生成后 24 小时内没有用来接入（或是在平台升级之前生成的）。「直接注册门」里点「生成新的连接密钥」，换地址时关掉「更换地址」再打开，就有一把新的；把它放进门的 GATE_KERNEL_TOKEN_FILE 并重启门，再试。',
    en: 'This connection secret has expired: it was not used within 24 hours of minting it (or was minted before the platform’s upgrade). In “Register a gate directly” select “Generate a new connection secret”, or close “Move to a new address” and open it again, for a new one; put it in the gate’s GATE_KERNEL_TOKEN_FILE, restart the gate, and try again.',
  },
  gate_address_unchanged: {
    zh: '门已经在这个地址上了。要换地址，填一个新的地址。',
    en: 'The gate is already at this address. Enter a new address to move it.',
  },
  gatekeeper_not_self_connected: {
    zh: '这个门是平台提供的，地址由平台管理员在「集成」里维护，工作区不能自己更换。',
    en: 'This gate is provided by the platform; a platform admin maintains its address under Integrations, not the workspace.',
  },
  gate_address_preview_changed: {
    zh: '门的地址、新主机的接口清单或这个申请在你看过之后变了。重新预览（或重新打开申请）再决定。',
    en: 'The gate’s address, the new host’s manifest or the proposal changed since you looked. Preview again (or reopen the proposal), then decide.',
  },
  gate_address_manifest_mismatch: {
    zh: '新地址上的门描述的动作和这个工作区已发布的不完全一样。在新主机上运行同一个门（或先重新读取这个门的清单并发布），再预览。审批时遇到：驳回申请，由工作区所有者重新申请。',
    en: 'The gate at the new address does not describe exactly the actions this workspace published. Run the same gate on the new host (or re-read and publish this gate’s manifest first), then preview again. When approving: reject it, and the workspace owner proposes again.',
  },
  gate_address_change_pending: {
    zh: '这个门已经有一个等平台管理员批准的更换申请。先撤回它，再提新的。',
    en: 'This gate already has a proposal awaiting the platform administrator. Withdraw it to propose another.',
  },
  gate_address_change_decided: {
    zh: '这个申请已经被批准、驳回、撤回或已过期，不能再操作。刷新看看它现在的状态。',
    en: 'This proposal has already been approved, rejected, withdrawn or has expired. Refresh to see where it stands.',
  },
  gate_address_change_expired: {
    zh: '申请超过 24 小时没有被决定，已经过期。工作区所有者可以用新的连接密钥重新申请。',
    en: 'The proposal was not decided within 24 hours and has expired. The workspace owner can propose again with a new connection secret.',
  },
  gate_address_change_blocked: {
    zh: '这个门还有升级前发起、没有结束的请求，它们没有记录发起时的地址。这些请求在申请换地址的工作区里，要由那里的工作区所有者在「审批」页处理，或等它们结束，之后再批准。',
    en: 'The gate still has requests made before the upgrade that have not finished, and they do not record the address they were made for. They are in the workspace that proposed the move: its owner deals with them on the Approvals page, or they finish; approve after that.',
  },
  gate_address_change_not_found: {
    zh: '找不到这个申请。刷新列表再试。',
    en: 'This proposal was not found. Refresh the list and try again.',
  },
  gate_address_changed: {
    zh: '这个请求发起之后，门换到了新地址；请求只在发起时的地址执行，所以没有发出。还需要的话重新发起。',
    en: 'The gate moved to a new address after this request was made; a request runs only at the address it was made for, so nothing was sent. Request it again if it is still needed.',
  },
  credentials_in_observe_params: {
    zh: '参数里带了凭据，调用没有发出。不要把凭据当参数传，门会用自己配置的凭证认证。',
    en: 'The parameters carry a credential, so nothing was sent. Do not pass credentials as parameters; the gate authenticates with its own.',
  },
  // S11 GO5b: a goal's revision reason or a note, refused for a credential-looking value; legacy
  // 420: an Operation's description too (the catalog's edit dialog says it in its own terms).
  credentials_in_text: {
    zh: '这段文字看起来带了凭据（token、key 或密码的值，或 Bearer、Authorization、name=value 这类写法），已拒绝，什么也没保存。写清发生了什么，不要写凭据的值，比如写「token 过期了」。',
    en: 'The text looks like it carries a credential (a token, key or password value, or a Bearer, Authorization or name=value form), so it was refused and nothing was saved. Say what happened without the value, for example "the token expired".',
  },
  // Legacy 420: text sent back with the [redacted] mark a read showed in it (the catalog's edit
  // dialog says it on the description field).
  redacted_text_submitted: {
    zh: '文字里还留着 [redacted]：那里的原文已经遮住，不会填回来，什么也没保存。请把这一段重新填写。',
    en: 'The text still holds [redacted]: the original there was masked and is never filled back in, so nothing was saved. Write that part again.',
  },
  // S10 E3-1c (kernel application/eval-seal): what a Worker would start with carried a run of a
  // holdout case's text or a suite's canary. A person's call meets it only there or in the chat
  // composer, which says it its own way (`composerEvaluationContentStep`). Never says which case
  // or which part: the refusal must not teach anyone what is held out.
  evaluation_content_withheld: {
    zh: 'Worker 要读的内容（任务输入、系统提示词、平台的附加指令或挂载的 Skill）里有评测用例集留作测试的部分（只在「评测」给人看，任何智能体都不能读到），所以 Worker 没有启动，任务记为失败，原因写「含评测保留的内容」。在任务输入里的话，去掉那一段再试；在平台的附加指令里的话，平台管理员可以在「平台设置」里修改；在系统提示词或 Skill 里的话，需要工作区的所有者或构建者修改。',
    en: 'What the Worker would read (the task input, its system prompt, the platform’s appended instructions or a mounted Skill) holds text an evaluation suite keeps for testing (shown to people under Evaluation only; no agent may read it), so the Worker was not started and the task is recorded as failed, reserved for evaluation. If it is in the task input, remove that part and try again; if it is in the platform’s appended instructions, a platform administrator can change them in Platform settings; if it is in the system prompt or a Skill, a workspace owner or builder can change it.',
  },
  // S10 E3-2c (kernel application/eval-seal hold.ts): the agents of whoever this was for — a
  // person's own, or the evaluation's — are paused by the seal. Never says which refusals opened
  // it. The chat composer says it its own way (`composerProbeHoldStep`); the evaluation page lists
  // whose agents are paused under its budget (`components/evaluation/SealHolds`).
  evaluation_probe_hold: {
    zh: `评测防泄漏在 ${EVAL_SEAL_HOLD_WINDOW_HOURS} 小时内 ${EVAL_SEAL_HOLD_THRESHOLD} 次拦下了要交给这些智能体的评测保留内容，像是在逐字试探留作测试的用例，所以它们已被暂停：调用、启动 Worker、开始对话和评测都不会执行。工作区所有者在「评测」查看后可以解除。`,
    en: `The evaluation seal stopped content reserved for evaluation on its way to these agents ${EVAL_SEAL_HOLD_THRESHOLD} times within ${EVAL_SEAL_HOLD_WINDOW_HOURS} hours — the pattern of probing held-out cases one character at a time — so they are paused: no call, Worker start, chat turn or evaluation runs for them. A workspace owner can review and release the pause under Evaluation.`,
  },
  // The fallback when no form shows it on its own field (each form says where the credential goes
  // in its own terms): no field name here, since not every place that refuses it has one.
  credentials_in_connection_params: {
    zh: '地址里带了凭据（URL 里的用户名密码，或 token、key 之类的查询参数），已拒绝，什么也没保存。地址里只写地址；凭据交给门保管，不要写进任何地址。',
    en: 'An address carries a credential (a user name and password in the URL, or a token or key in its query), so it was refused and nothing was saved. Keep addresses to the address; the credential belongs to the gate, never in an address.',
  },
  // Legacy 232 (UX acceptance of #593): an agent's request_action naming nothing the gate runs.
  // Said to the person reading the chat, not to the agent: nothing waits on them.
  unknown_operation: {
    zh: '这个门上没有这个名字的动作（或它已弃用），所以什么也没有发起，也不会进审批队列，不需要你处理。智能体一般会先查门上有哪些动作，再重新发起。如果它反复用错名字，到能力目录看这个门提供哪些动作；缺少需要的动作时，请构建者提议一个。',
    en: 'This gate has no action by that name (or it is deprecated), so nothing was requested, nothing entered the approval queue, and nothing needs you. The agent usually looks up what the gate runs and requests again. If it keeps using a wrong name, check in the catalog which actions this gate offers; if the one it needs is missing, ask a builder to propose it.',
  },
  // Legacy 232 (review #493): a new Operation name that is empty, too long or carries a hidden
  // character — refused before anything was written.
  invalid_operation_name: {
    zh: '新动作的名字为空、超过 128 个字符，或含有看不见的字符（控制字符、零宽字符、会颠倒文字方向的字符），所以没有写入任何东西。换一个只用可见字符、不超过 128 个字符的名字后重新提议。已有的动作不受影响。',
    en: 'The new action’s name is empty, longer than 128 characters, or carries a character you cannot see (a control, zero-width or text-reversing character), so nothing was written. Propose it again under a name of visible characters, at most 128 long. Existing actions are not affected.',
  },
  // Legacy 320: U+0000 in a name, an id or a setting — refused before anything was written. The
  // same note serves a form the person sent and an agent's call shown in the chat. This is the
  // wording when nothing names the field or the character (legacy 849: U+0000 or half of an
  // emoji); `unstorableTextNextStep` says which when the kernel's message does.
  unstorable_text: {
    zh: `提交的文字里${UNSTORABLE_TEXT_ANY_STEP.zh}`,
    en: `The text sent ${UNSTORABLE_TEXT_ANY_STEP.en}`,
  },
  // Legacy K (review of #538, G3).
  operation_definition_mismatch: {
    zh: '门现在运行的定义和这次调用批准的那一版不一样，调用没有执行。平台提供的系统：先由平台管理员在「集成」采用门的新清单；再在「系统与授权」打开它，点「与门公告对齐」，到能力目录发布打开的修订草稿，然后重新发起。自己接入的门：在「系统与授权」打开它，点「重新读取门的清单」，到能力目录发布打开的修订草稿，然后重新发起。如果门运行的新定义声明了只能由门自己设置的参数，修订发布不了，要等门的维护者去掉这些参数。',
    en: 'The gate now runs a different definition from the one this call was approved under, so nothing ran. For a platform-provided system: first a platform admin adopts the gate’s new manifest under Integrations; then open the system in Systems, choose “Align with the gate’s announcement”, publish the revision draft it opens in the catalog, and request again. For a gate you connected yourself: open it in Systems, choose “Re-read the gate’s manifest”, publish the revision draft it opens in the catalog, and request again. If the new definition the gate runs declares params only the gate sets, its revision cannot be published until the gate’s maintainer drops them.',
  },
  // Legacy 848: the 409 (legacy 220) — the stored definition does not parse. A request made while
  // the Operation was not published reads `OPERATION_NOT_PUBLISHED_STEP` instead.
  operation_definition_unavailable: {
    zh: '这个动作存着的定义不是有效的动作，平台没有可以交给门核对的定义，调用没有发出。到「系统与授权」打开它所在的系统，点「重新读取门的清单」（平台提供的系统点「与门公告对齐」），按门现在运行的定义为它打开修订草稿；再到能力目录发布这份修订，然后重新发起。如果重新读取后没有为它打开修订（门的清单里没有它，或者门公告的这一条也不合格），要请门的维护者修门的清单。',
    en: 'This action’s stored definition is not a valid action, so the platform has no definition to hold the gate to and nothing was sent. Open its system under Systems & access and choose “Re-read the gate’s manifest” (“Align with the gate’s announcement” for a platform-provided system) to open a revision draft carrying what the gate runs now; publish that revision in the catalog, then request again. If no revision is opened for it (the gate’s manifest does not describe it, or describes it invalidly too), the gate’s maintainer has to fix the gate’s manifest.',
  },
  // Console G4: a gate's own draft is fixed in the gate's manifest, not here — the old copy said
  // "remove them from the parameters and publish again", which no console form can do.
  gate_owned_params: {
    zh: '这个动作声明了只能由门自己设置的参数（说明调用者或去向的请求头、查询参数里的凭据、cookie，或调用地址已经固定的查询参数），门每次都会拒绝，所以没有发布。要门的维护者从门的清单里去掉它们：去掉后到「系统与授权」打开这个系统，平台提供的系统点「与门公告对齐」，工作区自己接入的系统点「重新读取门的清单」，重写草稿再发布。',
    en: 'This action declares params only the gate sets (a header saying who calls or where the call goes, a credential in the query, a cookie, or a query parameter the call address fixes); the gate would refuse every call, so it was not published. The gate’s maintainer has to drop them from the gate’s manifest: then open the system under Systems & access — “Align with the gate’s announcement” for a platform-provided system, “Re-read the gate’s manifest” for one the workspace connected itself — to rewrite the draft, and publish it.',
  },
  // Legacy 287: an ActionRequest's failure reason says whether the call left the platform. The
  // first two ran nothing and may be requested again; the third may have run.
  gate_unreachable: {
    zh: '这次调用没有发出：连不上这个系统的门，门上什么都没有执行。门恢复后可以重新发起；反复出现时，请检查这个门实例的状态。',
    en: 'This call was not sent: the system’s gate could not be reached, so nothing ran. Request it again once the gate is back; if it keeps happening, check this gate instance.',
  },
  apply_not_received: {
    zh: '门上没有这次请求执行过的记录，所以什么都没跑。仍然需要的话，重新发起。',
    en: 'The gate has no record of this request having run, so nothing ran. Request it again if it is still wanted.',
  },
  outcome_unknown: {
    zh: '这个动作可能已经执行，也可能没有，平台无法确认。不要直接重试：先到目标系统核对它是否生效，再决定要不要重新发起。',
    en: 'This action may or may not have run, and the platform cannot tell which. Do not just retry: check on the target system whether it took effect, then decide whether to request it again.',
  },
  // Legacy 315: the kernel also refuses a publish that would supersede a live version someone
  // else proposed — then "its proposer" is the caller, so the sentence names both cases.
  not_proposer: {
    zh: '这一步只能由提议人或工作区所有者来做：这一项，或它要替换的现行版本，是别人提议的。请那位提议人或工作区所有者来操作。',
    en: 'Only the proposer or a workspace owner can do this: this item, or the live version it would replace, was proposed by someone else. Ask that proposer or a workspace owner.',
  },
  not_published: { zh: '先发布，再做这一步。', en: 'Publish it first.' },
  // Legacy 493: what a step refers to (an Operation, a Worker) is what does not resolve, not another
  // step; `stepReferenceText` names the step and why when the kernel's message says.
  invalid_step_reference: {
    zh: '流程有一步引用的动作或 Worker 现在用不了：没有发布、已不存在，或不是 Worker。逐步检查各步引用的动作和 Worker 定义。',
    en: 'An action or Worker a step of this Procedure refers to cannot be used now: it is not published, no longer exists, or is not a Worker. Check what each step refers to.',
  },
  // Legacy 302: `definitionReferenceText` names each field and value when the kernel's details do.
  unresolved_references: {
    zh: '这份 Worker 定义引用的能力、门、Skill 或模型有的不存在，所以没有发布。按它改一版、去掉或换掉这些引用，再发布新的草稿。',
    en: 'A capability, gate, Skill or model this Worker definition names is not there, so it was not published. Propose a version without them, then publish that.',
  },
  unknown_quota_key: {
    zh: '这个配额项不存在。刷新页面后重新选择。',
    en: 'No such quota key. Reload the page and choose again.',
  },
  proposed_goal_limit: {
    zh: '先确认或驳回一个等待确认的目标，再提议新的。',
    en: 'Confirm or reject one of the goals waiting first, then propose a new one.',
  },
  quota_exceeded: {
    zh: '已经达到配额上限。要继续用，需要工作区所有者调整配额，或者等配额周期重置。',
    en: 'The quota is used up. Wait for the period to reset; to go on sooner, a workspace owner needs to raise it.',
  },
  service_unavailable: {
    zh: '它依赖的服务暂时不可用，或者它要读的文件坏了。稍后重试；反复出现时，需要平台管理员查看平台运行状态和服务日志。',
    en: 'A service it depends on is unavailable, or a file it reads is broken. Retry later; if it keeps happening, a platform administrator can check the platform status and the service logs.',
  },
  internal_error: {
    zh: '平台内部出错了。稍后重试；反复出现时，把「技术细节」发给平台管理员。',
    en: 'The platform hit an internal error. Retry later; if it keeps happening, send the technical details to a platform administrator.',
  },
  // Legacy 673: no answer is not "nothing happened" — the request may have reached the kernel and
  // run, so the next step is to look first, not to do it again.
  timeout: {
    zh: '平台没有及时答复，这次操作可能已经生效，也可能没有。连接恢复后先看看结果，再决定要不要重做。',
    en: 'The platform did not answer in time, so this may or may not have taken effect. Once the connection is back, check the result before doing it again.',
  },
  connection_closed: {
    zh: '和平台的连接断了。页面会自己重新连接，连上后再试一次。',
    en: 'The connection to the platform closed. The page reconnects by itself; try again once it is back.',
  },
  // Legacy 333 (UX review of #605, P3-1): the caller's own AgentProfile excludes the Worker. The
  // profile is the person's own preference, so the person is the one who turns it back on.
  worker_definition_not_enabled: {
    zh: '你在「我的智能体」里排除了这个 Worker，智能体不能委派给它，这次什么也没有创建。需要它的话，到「我的智能体」的「Worker 定义」里重新勾选并保存，然后重新发起。',
    en: 'You excluded this Worker in My Agent, so your agent cannot delegate to it and nothing was created. If you need it, tick it again under Worker definitions in My Agent, save, and request again.',
  },
  // Sweep of kernel codes with no console copy (legacy 333 follow-up): each says what was refused,
  // that nothing was written, and who acts next and where.
  endpoint_is_platform_gate: {
    zh: '这个地址是平台已经提供的门实例，工作区不能自己再接入一遍，什么也没有保存。到能力目录启用这个平台门；在那里看不到它时，需要平台管理员处理。',
    en: 'This address belongs to a gate instance the platform already provides; a workspace cannot connect it again itself, and nothing was saved. Enable that platform gate from the catalog; if it is not there, it needs a platform administrator.',
  },
  connector_not_self_serve: {
    zh: '平台目前不允许工作区自己接入这类系统（平台管理员关闭了它，或改由平台提供），什么也没有保存。平台提供的话，到能力目录启用它的门实例；否则需要平台管理员在「集成」里开放。',
    en: 'The platform does not let a workspace connect this kind of system itself right now (a platform administrator turned it off, or provides it as a preset), and nothing was saved. If the platform provides it, enable one of its gate instances from the catalog; otherwise a platform administrator can allow it under Integrations.',
  },
  module_not_found: {
    zh: '这个平台部署的模块索引里没有它，什么也没有改。刷新页面后重新选择；还是要用它的话，需要平台管理员确认部署里带了这个模块。',
    en: 'This deployment’s module index does not carry it, and nothing changed. Reload the page and choose again; if it is still needed, a platform administrator can check the deployment ships this module.',
  },
  // S11 P1-C: `preview_pack_install` / `install_pack` named a pack this deployment does not ship.
  pack_not_found: {
    zh: '这个平台部署附带的能力包里没有它，什么也没有改。刷新页面后重新选择；还是要用它的话，需要平台管理员确认部署里带了这个能力包。',
    en: 'This deployment ships no such pack, and nothing changed. Reload the page and choose again; if it is still needed, a platform administrator can check the deployment ships this pack.',
  },
  // S11 P1-F: `install_pack` for a pack whose `requires.packs` this workspace does not meet.
  pack_dependency_unmet: {
    zh: '这个能力包建立在别的能力包之上，它们在工作区里还没装好（没有安装，或者版本不够新），所以什么也没有安装。在这个能力包的「依赖的能力包」里先把它们装好，再回来安装。',
    en: 'This pack builds on other packs that the workspace does not have yet (not installed, or not a recent enough version), so nothing was installed. Install them first under Packs it builds on on this pack’s page, then come back.',
  },
  // S10 E3-1a: another evaluation suite in the workspace already has this name (case ignored).
  eval_suite_name_taken: {
    zh: '工作区里已经有同名的用例集（不区分大小写），什么也没有保存。换一个名字再试。',
    en: 'The workspace already has an evaluation suite by this name (case ignored), and nothing was saved. Choose another name.',
  },
  // S10 E3-1b: cases the suite holds answer calls through the fixture gate to remove.
  fixture_gate_in_use: {
    zh: '用例集里还有用例的模拟规则在用这个门，移除了它们就没有答案了，所以什么也没有改。先在「用例」一节编辑或退役这些用例，再移除这个门。',
    en: 'Cases the suite holds still answer calls through this gate, and removing it would leave those rules with no answer, so nothing changed. Edit or retire those cases under Cases first, then remove the gate.',
  },
  not_a_draft: {
    zh: '它已经发布或弃用了，只有草稿才能丢弃，什么也没有改。刷新后查看它现在的状态。',
    en: 'It has been published or deprecated meanwhile; only a draft can be discarded, and nothing changed. Refresh to see its current state.',
  },
  invalid_scope: {
    zh: '申请的权限范围里有不存在的能力，或只能由人在控制台使用的能力，什么也没有签发。刷新页面，重新选择范围后再试。',
    en: 'The requested scope names a capability that does not exist, or one only a person can use in the console, so nothing was issued. Reload the page, choose the scope again, and retry.',
  },
  service_principal_required: {
    zh: '外部运行时凭证只能签发给启用中的服务账号；这个身份是成员、智能体，或已停用，什么也没有签发。选一个启用中的服务账号，或先创建一个。',
    en: 'An external-runtime credential can only be issued to an active service account; this one is a person, an agent, or disabled, so nothing was issued. Pick an active service account, or create one first.',
  },
  ontology_violation: {
    zh: '工作区已发布的本体没有声明这种关系，或不允许它连接这两类对象，所以没有写入。到「图谱」查看本体允许的关系类型；需要新的关系类型时，请构建者提议本体修订。',
    en: 'The workspace’s published ontology does not declare this link type, or does not let it join these two kinds of object, so nothing was written. Check the link types the ontology allows under Graph; if a new one is needed, ask a builder to propose an ontology revision.',
  },
  source_identity_conflict: {
    zh: '同一类型下已经有一个同名的来源（别人的，或可见范围不同），什么也没有创建。换一个名称后重新注册。',
    en: 'A Source of this kind with that name already exists (someone else’s, or with the other visibility), so nothing was created. Register it again under another name.',
  },
  // The three `QuotaExceededError` codes (HTTP 429; WS `quota_exceeded` above), each naming the
  // quota the 「模型与配额」 page edits under the same label (`lib/quotas.ts`).
  depth_exceeded: {
    zh: 'Worker 一层层委派下去，超过了工作区的「派生链深度上限」，这次没有创建任务。让智能体少嵌套几层后重新发起；要调高这个上限，需要工作区所有者在「模型与配额」里改。',
    en: 'Workers delegating to Workers went past the workspace’s max delegation depth, so no task was created. Have the agent nest less and request again; raising the limit needs a workspace owner, under Models.',
  },
  concurrency_exceeded: {
    zh: '你同时在运行的 Worker 任务已经达到工作区的「每用户并发 Worker 运行数」，这次没有创建任务。等一些任务结束（可以在「任务」里查看或取消）；要调高这个上限，需要工作区所有者在「模型与配额」里改。',
    en: 'You already have as many Worker tasks running as the workspace’s concurrent Worker runs per user allows, so no task was created. Wait for some to finish (see or cancel them under Tasks); raising the limit needs a workspace owner, under Models.',
  },
  daily_cost_exceeded: {
    zh: '工作区今天的花费已经达到「每工作区日成本」，这次没有创建任务。等预算按天重置后再试；急需的话，需要工作区所有者在「模型与配额」调高它。',
    en: 'The workspace’s spending today has reached its daily cost budget, so no task was created. Retry once the budget resets for the next day; if it cannot wait, a workspace owner can raise it under Models.',
  },
  // S10 E3-2a: this UTC month's evaluation spending reached `evaluation.monthly_cost_budget_usd`.
  evaluation_budget_exhausted: {
    zh: '这个月的评测花费已经达到「评测月度预算」，什么也没有启动。等下个月（UTC）预算重置后再试；急需的话，需要工作区所有者在「模型与配额」调高它。',
    en: 'Evaluation spending this month has reached the monthly evaluation budget, so nothing was started. Retry once it resets next month (UTC); if it cannot wait, a workspace owner can raise it under Models.',
  },
  // S10 E3-2b: what is left of the month's evaluation budget does not cover a draft evaluation's
  // first stage; the draft's check before it starts; a draft whose evaluation runs.
  evaluation_budget_insufficient: {
    zh: '这个月剩下的评测预算不够跑草稿评测的第一个阶段，什么也没有启动。等下个月（UTC）预算重置后再试；急需的话，需要工作区所有者在「模型与配额」调高「评测月度预算」。',
    en: 'What is left of this month’s evaluation budget does not cover the draft evaluation’s first stage, so nothing was started. Retry once it resets next month (UTC); if it cannot wait, a workspace owner can raise the monthly evaluation budget under Models.',
  },
  draft_check_failed: {
    zh: '草稿没有通过评测前的检查（像凭证的值、平台 id、太长、和基线一样、改动太多，或含评测保留的内容），什么也没有启动。在 Skill 草稿的「评测」对话框里看具体是哪几项，改好草稿后再评测。',
    en: 'The draft did not pass the check before an evaluation (a credential-like value, a platform id, too long, the same as its baseline, too many changes, or text evaluation keeps back), so nothing was started. Open Evaluate on the Skill draft to see which, fix the draft, then evaluate it again.',
  },
  draft_evaluating: {
    zh: '这个草稿正在评测，评测结束或取消之前不能发布、丢弃、拒绝它，也不能再开一次评测，什么也没有改。到「评测 → 草稿评测」查看进度，需要的话在那里取消。',
    en: 'This draft is being evaluated: until the evaluation ends or is cancelled it cannot be published, discarded, rejected or evaluated again, and nothing changed. See its progress under Evaluation → Draft evaluations, and cancel it there if you need to.',
  },
  // S10 E3-3a: the publish named evidence that is no longer the draft's newest evaluation, or left
  // a failure of a regressed / worse evaluation unacknowledged.
  evaluation_changed: {
    zh: '这份草稿的评测证据在你看过之后变了（又有一次评测结束），没有发布。看过 Skill 草稿详情「发布审阅」里最新的评测证据后再发布。',
    en: 'This draft’s evaluation evidence changed after you looked at it (another evaluation ended), so nothing was published. Look over the newest evidence under Publish review on the Skill draft, then publish.',
  },
  evaluation_review_required: {
    zh: '这份草稿的评测发现了失败（「有回归」或「差于基线」），发布前要逐条写下为什么仍然发布，没有发布。在 Skill 草稿详情点「发布」，逐条写好理由后再发布。',
    en: 'This draft’s evaluations found failures (Regressed or Worse): each is acknowledged with why it is published anyway before a publish, so nothing was published. Use Publish on the Skill draft, give each a reason, then publish.',
  },
  ...PRINCIPAL_REFUSAL_NEXT_STEPS,
};

/**
 * An error as the console shows it (console audit P1-1): a short title, a body that says what
 * happened in the viewer's language and what to do next, and the kernel's own text plus the raw
 * code for the 「技术细节」 disclosure (`kit/error-details`). The body's sources, most specific
 * first: the page's own `overrides` for this code, a sentence the console wrote itself
 * (`lib/localized-error`), `lib/platform-errors.ts`'s copy, the model proxy's copy, the
 * transport sentence, `ERROR_NEXT_STEPS`; for an unknown code with none of those, a line that
 * points at the technical details.
 */
export interface PresentedError {
  readonly code: string;
  readonly title: string;
  readonly message: string;
  /** The kernel's (or browser's) own text, for the technical details; null when empty or when
   *  it says nothing the body does not. */
  readonly raw: string | null;
  /** Whether `message` is copy written for this code (false: the generic pointer at the
   *  technical details). */
  readonly curated: boolean;
}

export type ErrorOverrides = Readonly<Record<string, string>>;

export function presentError(
  err: unknown,
  t: Translate,
  overrides?: ErrorOverrides,
): PresentedError {
  const described = describeError(err);
  const step =
    (described.code === 'operation_refused' ? operationRefusedStep(described.message) : null) ??
    ownEntry(ERROR_NEXT_STEPS, described.code);
  const curated =
    (overrides ? ownEntry(overrides, described.code) : undefined) ??
    (err instanceof LocalizedError ? err.message : null) ??
    ontologyLinkEndpointMessage(err, t) ??
    ontologyLinkEndpointOutsideRequiresMessage(err, t) ??
    platformErrorMessage(err, t) ??
    adminAgentRefusalMessage(err, t) ??
    llmAdminErrorMessage(err, t) ??
    transportErrorMessage(err, t) ??
    stepReferenceMessage(err, t) ??
    definitionReferenceMessage(err, t) ??
    targetRefusedMessage(err, described, t) ??
    attachmentRefusalMessage(err, described, t) ??
    (described.code === 'unstorable_text'
      ? unstorableTextNextStep(described.message, t)
      : step
        ? t(step.zh, step.en)
        : null);
  const message =
    curated ??
    t(
      '操作没有完成，原因见下方「技术细节」。',
      'This did not complete; see the technical details below.',
    );
  // A console-written sentence is the body itself; only its underlying detail goes in the fold.
  const raw = (err instanceof LocalizedError ? (err.detail ?? '') : described.message).trim();
  return {
    code: described.code,
    title: localizedErrorTitle(described, t),
    message,
    raw: raw.length > 0 && raw !== message && raw !== described.title ? raw : null,
    curated: curated !== null,
  };
}

/** Legacy 493: an `invalid_step_reference` whose step and reason the kernel's message says. */
function stepReferenceMessage(err: unknown, t: Translate): string | null {
  const refusal = stepReferenceRefusalOf(err);
  return refusal === null || refusal.reason === 'unresolved' ? null : stepReferenceText(refusal, t);
}

/** Legacy 302: an `unresolved_references` whose fields and values the kernel's details say. */
function definitionReferenceMessage(err: unknown, t: Translate): string | null {
  const refusal = definitionReferenceRefusalOf(err);
  return refusal === null ? null : definitionReferenceText(refusal, t);
}

/** Legacy 700: the gate's endpoint uses `http://` to the public internet — refused since legacy
 *  413, so a gate connected before it is refused on every call until it is connected again. */
const PLAINTEXT_PUBLIC_TARGET = describeOutboundTargetRefusal('plaintext-public');

/** Legacy 700: whether a gate refusal's text (an error's message, a tool call's failure reason)
 *  is the plain-`http://` rule — the kernel's message carries the rule's sentence. */
function isPlaintextPublicRefusal(text: string): boolean {
  return text.includes(PLAINTEXT_PUBLIC_TARGET);
}

/** Legacy 848: the kernel's wording for an Operation whose stored definition does not parse
 *  (`OperationDefinitionUnreadableError`, kernel governance/gatekeepers/definition.ts — copied by
 *  hand; if the kernel rewords it, this falls back to the not-published step); any other `operation_definition_unavailable` reason is a
 *  request made while the Operation was neither published nor drafted. */
const UNREADABLE_DEFINITION = 'stored definition is not a valid Operation';

/** Legacy 848: a request made against no definition — the code's meaning before legacy 220 (made
 *  while the Operation was neither published nor drafted, or before requests recorded a definition
 *  and not published now). */
const OPERATION_NOT_PUBLISHED_STEP = {
  zh: '这个请求没有批准过的定义，调用没有执行：发起时这个动作没有发布也没有草稿，或者请求是在平台开始记下定义之前发起的、它现在也没有发布。先在能力目录发布它，再重新发起。',
  en: 'This request has no approved definition, so nothing ran: the action was neither published nor drafted when it was requested, or it was requested before the platform recorded definitions and is not published now. Publish it in the catalog first, then request again.',
} as const;

/** `@nexttime/gatekeeper-base`'s wording when a param is one only the gate sets
 *  (`GateOwnedParamRefusedError` — copied by hand; if the gate rewords it, this falls back to the
 *  copy for any refusal). */
const GATE_OWNED_PARAM = "Only the gate's own configuration sets these";

const GATE_OWNED_PARAM_STEP = {
  zh: '门拒绝了这次调用：请求头、凭据类的查询参数和 cookie 由门自己设置，不能作为参数传入。在接口清单里去掉这个参数后重新导入。',
  en: 'The gate refused this call: headers, credential query parameters and cookies are set by the gate, not passed as parameters. Remove the parameter from the manifest and import it again.',
} as const;

/** Legacy 1153: the gate changes only the compose projects a platform administrator allowed — what
 *  each rule that stopped a call means, and who can do what about it. */
const CHANGE_SCOPE_STEPS: Readonly<
  Record<GateChangeRefusalRule, { readonly zh: string; readonly en: string }>
> = {
  list_unset: {
    zh: '还没人设过这个门可以改动哪些 compose 项目，所以它拒绝一切改动，什么都没有执行。需要平台管理员在「集成 → 门实例」打开这个门，在「编辑 → 可以改动的 compose 项目」勾选目标所在的项目。勾好之后，你再重新发起。',
    en: 'Nobody has set which compose projects this gate may change, so it refuses every change and nothing ran. A platform administrator can open the gate under Integrations → Gate instances and tick the target’s project under Edit → Compose projects it may change. Once that is done, request it again.',
  },
  not_listed: {
    zh: '目标所在的 compose 项目不在这个门可以改动的名单上，什么都没有执行。确实要改动它，需要平台管理员在「集成 → 门实例」打开这个门，在「编辑 → 可以改动的 compose 项目」勾选这个项目。勾好之后，你再重新发起。',
    en: 'The target’s compose project is not among those this gate may change, so nothing ran. If it should be, a platform administrator can open the gate under Integrations → Gate instances and tick the project under Edit → Compose projects it may change. Once that is done, request it again.',
  },
  platform_project: {
    zh: '目标属于平台自己的 compose 项目。这个门从不改动它，改名单也没有用，什么都没有执行。请换一个目标。',
    en: 'The target belongs to the platform’s own compose project. This gate never changes it, whatever the list says, so nothing ran. Pick another target.',
  },
  no_project: {
    zh: '目标容器不属于任何 compose 项目。这个门只改动名单上的项目里的容器，改名单也没有用，什么都没有执行。要让它能改：先用 docker compose 启动这个容器；它的项目还需要平台管理员在名单里勾选。勾好之后，你再重新发起。',
    en: 'The target container belongs to no compose project. This gate only changes containers of the projects on its list, so no list can allow it and nothing ran. To make it changeable, start the container with docker compose; a platform administrator can then tick its project on the list. Once that is done, request it again.',
  },
  platform_unknown: {
    zh: '这个门认不出哪个 compose 项目是平台自己的，所以拒绝一切改动，什么都没有执行。需要平台管理员在「集成 → 门实例」打开这个门，按顶部的说明修好。修好之后，你再重新发起。',
    en: 'This gate cannot tell which compose project is the platform’s own, so it refuses every change and nothing ran. A platform administrator can open the gate under Integrations → Gate instances and fix it as the note at the top says. Once that is done, request it again.',
  },
  list_unavailable: {
    zh: '这个门没能从平台取到可以改动的 compose 项目名单，所以没有改动，什么都没有执行。稍后重新发起；反复出现时，需要平台管理员在「集成 → 门实例」检查这个门。',
    en: 'This gate could not read from the platform which compose projects it may change, so nothing ran. Request it again shortly; if it keeps happening, a platform administrator can check the gate under Integrations → Gate instances.',
  },
};

/** Legacy 1164: the gate reads a platform service's log only when a platform administrator named the
 *  service — what each rule that stopped a read means, and who can do what about it. */
const LOG_SCOPE_STEPS: Readonly<
  Record<GateLogRefusalRule, { readonly zh: string; readonly en: string }>
> = {
  list_unset: {
    zh: '这是平台自己的服务的日志，要平台管理员点名才给读，现在还一个都没点，所以没有读到。需要平台管理员在「集成 → 门实例」打开这个门，在「编辑 → 可以读日志的平台服务」勾选这个服务。勾好之后再读一次。',
    en: 'This is the log of one of the platform’s own services. It can be read only once a platform administrator has named the service, and none has been named yet, so nothing was read. A platform administrator can open the gate under Integrations → Gate instances and tick the service under Edit → Platform services whose log can be read. Once that is done, read it again.',
  },
  not_listed: {
    zh: '这是平台自己的服务的日志，平台管理员没有点它的名，所以没有读到。确实要读，需要平台管理员在「集成 → 门实例」打开这个门，在「编辑 → 可以读日志的平台服务」勾选这个服务。勾好之后再读一次。用 docker compose run 起的一次性容器不算服务，勾了也读不到。',
    en: 'This is the log of one of the platform’s own services, and a platform administrator has not named it, so nothing was read. If it should be readable, a platform administrator can open the gate under Integrations → Gate instances and tick the service under Edit → Platform services whose log can be read. Once that is done, read it again. A one-off container started with docker compose run is no service, and ticking does not open it.',
  },
  platform_unknown: {
    zh: '这个门认不出哪个 compose 项目是平台自己的，分不清日志是谁的，所以什么日志都不给读。需要平台管理员在「集成 → 门实例」打开这个门，按顶部的说明修好。修好之后再读一次。',
    en: 'This gate cannot tell which compose project is the platform’s own, so it cannot tell whose log it is and reads none; nothing was read. A platform administrator can open the gate under Integrations → Gate instances and fix it as the note at the top says. Once that is done, read it again.',
  },
  list_unavailable: {
    zh: '这个门没能从平台取到哪些平台服务的日志可以读，所以没有读到。稍后再读一次；反复出现时，需要平台管理员在「集成 → 门实例」检查这个门。',
    en: 'This gate could not get from the platform which platform services’ logs can be read, so nothing was read. Read it again shortly; if it keeps happening, a platform administrator can check the gate under Integrations → Gate instances.',
  },
};

/** What to do about an `operation_refused`, by what `text` (the gate's message, a failure reason)
 *  says was refused. */
function operationRefusedStep(text: string): { readonly zh: string; readonly en: string } | null {
  const rule = gateChangeRefusalRuleOf(text);
  if (rule !== null) return CHANGE_SCOPE_STEPS[rule];
  const logRule = gateLogRefusalRuleOf(text);
  if (logRule !== null) return LOG_SCOPE_STEPS[logRule];
  return text.includes(GATE_OWNED_PARAM) ? GATE_OWNED_PARAM_STEP : null;
}

/** Legacy 700: what to do when the gate's endpoint is `http://` to the public internet. */
function plaintextPublicTargetStep(t: Translate): string {
  return t(
    '这个门的地址用 http:// 连公网，调用没有发出：连接密钥和凭证会明文经过互联网，平台不再这样调用。工作区所有者要在「系统与授权」用门的 https:// 地址重新接入它；门在内网时，用它的内网地址接入，可以继续用 http://。',
    'This gate’s address uses http:// to the public internet, so nothing was sent: the connection secret and credentials would cross the internet unencrypted, and the platform no longer calls it that way. A workspace owner connects the gate again at its https:// address under Systems & access — or, for a gate inside your network, at its in-network address, where http:// is still fine.',
  );
}

/** Legacy 700: a `target_refused` said for its rule — `details.reason` over HTTP; over WS, which
 *  has no details, the rule's sentence in the message. `null` for any other rule (the general
 *  copy in `ERROR_NEXT_STEPS`) or code. */
function targetRefusedMessage(
  err: unknown,
  described: ErrorDescription,
  t: Translate,
): string | null {
  if (described.code !== 'target_refused') return null;
  const reason = err instanceof HttpError ? err.details?.reason : undefined;
  const plaintext =
    reason === undefined
      ? isPlaintextPublicRefusal(described.message)
      : reason === 'plaintext-public';
  return plaintext ? plaintextPublicTargetStep(t) : null;
}

/** One line for a toast: the readable body, else the kernel's own text, with the code in brackets
 *  so a report still names it. A toast that can carry the 「技术细节」 disclosure uses
 *  `errorToast` instead, which keeps the kernel's own text that this line drops. */
export function errorToastText(err: unknown, t: Translate, overrides?: ErrorOverrides): string {
  const shown = presentError(err, t, overrides);
  return `${shown.curated ? shown.message : (shown.raw ?? shown.message)} (${shown.code})`;
}

/** The 「技术细节」 a toast folds under its description: the stable code and the kernel's own text. */
export interface ErrorToastDetails {
  readonly code: string;
  readonly raw: string;
}

/**
 * Legacy 212: a failure toast's description and, when the console wrote that description, the
 * kernel's own text under 「技术细节」 (`components/ui/Toast` `details`) — `errorToastText` dropped
 * it, so a report from a toast could not say what the kernel answered. Nothing is hidden: with no
 * console sentence (or no kernel text beyond it) the line is `errorToastText`'s, code included.
 */
export function errorToast(
  err: unknown,
  t: Translate,
  overrides?: ErrorOverrides,
): { readonly description: string; readonly details?: ErrorToastDetails } {
  const shown = presentError(err, t, overrides);
  if (!shown.curated || shown.raw === null) {
    return { description: errorToastText(err, t, overrides) };
  }
  return { description: shown.message, details: { code: shown.code, raw: shown.raw } };
}

/** Gate refusals a tool call's result can name (`request_action`'s failure reason, an observe
 *  call's error) — the codes the reason starts with or the result carries. Legacy 287 adds what a
 *  failed `request_action` says about delivery: not sent (`gate_unreachable`,
 *  `apply_not_received`) or outcome unknown (`outcome_unknown`). Legacy 320 adds a call refused
 *  for U+0000 (`unstorable_text`). */
const GATE_REASON_CODES = [
  'operation_definition_mismatch',
  'operation_definition_unavailable',
  'operation_refused',
  'credentials_in_observe_params',
  'unknown_operation',
  'invalid_operation_name',
  'unstorable_text',
  'gate_unreachable',
  'apply_not_received',
  'outcome_unknown',
  // Legacy 700: not sent — the gate's own endpoint is not an allowed target.
  'target_refused',
  // Legacy 701 (I-GA3): not sent — the gate moved to a new address after the request was made.
  'gate_address_changed',
] as const;
const GATE_REASON_PATTERN = new RegExp(`\\b(${GATE_REASON_CODES.join('|')})\\b`);
/** A reason that starts with one of those codes (`"gate_unreachable: …"`, `"unstorable_text"`). */
const GATE_REASON_AT_START = new RegExp(`^(?:${GATE_REASON_CODES.join('|')})\\b`);
/** Where a result says its own outcome (legacy 224 ③): a `reason` or `code` at the top
 *  (`{"status":"failed","reason":"gate_unreachable: …"}`), an `error`'s `code`
 *  (`{"error":{"code":"…"}}`), and the same under pi's `details`. Legacy 779: a reason deeper
 *  down is about something else — one refused entry of a successful read (`get_task`'s
 *  `factsRejected[].reason`, `proposedOperationsRejected[].reason`) — not the call's outcome. */
const OUTCOME_PATHS: readonly string[] = [
  'reason',
  'code',
  'error.code',
  'details.reason',
  'details.code',
  'details.error.code',
];
/** pi's text result (`content[].text`): JSON in a string, read again as a result. */
const NESTED_RESULT_PATH = 'content.[].text';

/** The string a JSON string literal's body stands for (`raw` without its quotes), also when it
 *  was cut short mid-escape. */
function jsonStringValue(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\(.)/g, '$1');
  }
}

/** Whether JSON text — also one cut short (a persisted preview) — says one of the gate reason
 *  codes at one of `OUTCOME_PATHS`. A small scanner rather than `JSON.parse`: a preview cut short
 *  still says its outcome, at the top, before where it was cut. */
function saysGateReasonAsOutcome(text: string, depth = 0): boolean {
  interface Frame {
    readonly kind: '{' | '[';
    /** The path to this container, keys joined by `.` (`[]` for an array's entry). */
    readonly path: string;
    key: string | undefined;
    expectsKey: boolean;
  }
  const stack: Frame[] = [];
  const pathOf = (frame: Frame | undefined, key: string): string =>
    frame === undefined || frame.path === '' ? key : `${frame.path}.${key}`;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    const top = stack.at(-1);
    if (char === '\x22') {
      let end = i + 1;
      while (end < text.length && text[end] !== '\x22') end += text[end] === '\\' ? 2 : 1;
      const raw = text.slice(i + 1, Math.min(end, text.length));
      i = end + 1;
      if (top === undefined) continue;
      if (top.kind === '{' && top.expectsKey) {
        top.key = jsonStringValue(raw);
        top.expectsKey = false;
        continue;
      }
      const where = top.kind === '[' ? pathOf(top, '[]') : pathOf(top, top.key ?? '');
      const value = jsonStringValue(raw);
      if (OUTCOME_PATHS.includes(where) && GATE_REASON_AT_START.test(value)) return true;
      if (where === NESTED_RESULT_PATH && depth < 2 && saysGateReasonAsOutcome(value, depth + 1)) {
        return true;
      }
      continue;
    }
    if (char === '{' || char === '[') {
      const path =
        top === undefined ? '' : top.kind === '[' ? pathOf(top, '[]') : pathOf(top, top.key ?? '');
      stack.push({ kind: char, path, key: undefined, expectsKey: char === '{' });
    } else if (char === '}' || char === ']') {
      stack.pop();
    } else if (char === ',' && top?.kind === '{') {
      top.expectsKey = true;
    }
    i += 1;
  }
  return false;
}

/** Legacy 224 ③: whether a tool result carries a gate reason as its outcome — the field a refusal
 *  or a failed action reports it in — rather than merely mentioning a code somewhere in a
 *  successful result (a log line, a document about the codes, legacy 779: one refused entry of a
 *  read's answer). */
export function carriesGateReason(text: string): boolean {
  return saysGateReasonAsOutcome(text);
}

/** Reasons that say nothing about the system the call went to (UX acceptance of #602, P2-3): U+0000
 *  in the call's own text is refused by the kernel before any system is asked, so a link to the
 *  system would point the reader at the wrong place. */
const NOT_ABOUT_THE_SYSTEM: ReadonlySet<string> = new Set(['unstorable_text']);

/** How loud each reason's note is (UX acceptance of #586): not sent ran nothing and may be
 *  requested again, so it is a plain note; outcome unknown may have run, and a blind retry can
 *  do it twice, so it is the loudest; the gate's refusals ask for care. */
const GATE_REASON_TONES: Readonly<Record<string, 'info' | 'warn' | 'danger'>> = {
  gate_unreachable: 'info',
  apply_not_received: 'info',
  outcome_unknown: 'danger',
};

/** What to do about a gate refusal a tool call's result names (review of #538, G3) — the chat's
 *  tool row shows it above the raw result, which stays as the agent saw it. `target` names what
 *  the call did (`lib/action-outcome`'s `actionTargetLabel`, "container.restart（name: media）")
 *  and `system` the system (gate) it went to, so an outcome-unknown note says what to check and
 *  where — one Operation name can exist on two systems. `null` for any other result. */
/** UX acceptance of #612 (P2-4): `operation_definition_mismatch` said for the one kind of gate the
 *  call went to, when the reader knows which (the chat's tool row reads whether the system is linked
 *  to a platform gate instance) — the generic note above covers both for when it does not. */
export function definitionMismatchStep(source: 'platform' | 'self', t: Translate): string {
  return source === 'platform'
    ? t(
        '门现在运行的定义和这次调用批准的那一版不一样，调用没有执行。这是平台提供的系统：先由平台管理员在「集成」采用门的新清单；再在「系统与授权」打开它，点「与门公告对齐」，到能力目录发布打开的修订草稿，然后重新发起。如果门运行的新定义声明了只能由门自己设置的参数，修订发布不了，要等门的维护者去掉这些参数。',
        'The gate now runs a different definition from the one this call was approved under, so nothing ran. This is a platform-provided system: first a platform admin adopts the gate’s new manifest under Integrations; then open the system in Systems, choose “Align with the gate’s announcement”, publish the revision draft it opens in the catalog, and request again. If the new definition the gate runs declares params only the gate sets, its revision cannot be published until the gate’s maintainer drops them.',
      )
    : t(
        '门现在运行的定义和这次调用批准的那一版不一样，调用没有执行。这是工作区自己接入的门：打开这个系统，在「门的清单」点「重新读取门的清单」，到能力目录发布打开的修订草稿，然后重新发起。如果门运行的新定义声明了只能由门自己设置的参数，修订发布不了，要等门的维护者去掉这些参数。',
        'The gate now runs a different definition from the one this call was approved under, so nothing ran. This is a gate the workspace connected itself: open the system, choose “Re-read the gate’s manifest” under its manifest section, publish the revision draft it opens in the catalog, and request again. If the new definition the gate runs declares params only the gate sets, its revision cannot be published until the gate’s maintainer drops them.',
      );
}

export function gateReasonNextStep(
  text: string,
  t: Translate,
  target?: string,
  system?: string,
): {
  readonly code: string;
  readonly title: string;
  readonly message: string;
  readonly tone: 'info' | 'warn' | 'danger';
  /** Whether the system the call went to is where to look (the tool row links it). */
  readonly aboutTheSystem: boolean;
} | null {
  const code = GATE_REASON_PATTERN.exec(text)?.[1];
  if (code === undefined) return null;
  const step =
    (code === 'operation_refused' ? operationRefusedStep(text) : null) ??
    ownEntry(ERROR_NEXT_STEPS, code);
  if (!step) return null;
  const message =
    code === 'outcome_unknown' && (target !== undefined || system !== undefined)
      ? outcomeUnknownStep(t, target, system)
      : code === 'unstorable_text'
        ? unstorableTextNextStep(text, t)
        : code === 'target_refused' && isPlaintextPublicRefusal(text)
          ? plaintextPublicTargetStep(t)
          : code === 'operation_definition_unavailable' && !text.includes(UNREADABLE_DEFINITION)
            ? t(OPERATION_NOT_PUBLISHED_STEP.zh, OPERATION_NOT_PUBLISHED_STEP.en)
            : t(step.zh, step.en);
  return {
    code,
    title: t(ownEntry(CODE_TITLES_ZH, code) ?? code, ownEntry(CODE_TITLES, code) ?? code),
    message: withPlaintextTlsHint(message, text, t),
    tone: ownEntry(GATE_REASON_TONES, code) ?? 'warn',
    aboutTheSystem: !NOT_ABOUT_THE_SYSTEM.has(code),
  };
}

/** TLS record-layer errors a peer that does not speak TLS raises (which one depends on the OpenSSL
 *  version). Since legacy 287 they read as "may have been delivered" — the same error can come
 *  from plain text written into an established session — so the note adds the usual cause
 *  (#501's review of #586). */
const PLAINTEXT_TLS = /\bERR_SSL_(?:WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG)\b/;

/** `message`, followed by the usual cause when `text` (a failure reason) names a TLS record-layer
 *  error. */
export function withPlaintextTlsHint(
  message: string,
  text: string | null | undefined,
  t: Translate,
): string {
  if (!text || !PLAINTEXT_TLS.test(text)) return message;
  return `${message}${sentenceGap(t)}${t(
    '常见原因：https 地址指到了只讲明文 HTTP 的端口。',
    'A common cause: an https address pointing at a port that only speaks plain HTTP.',
  )}`;
}

/** The outcome-unknown next step naming what to check (`target`) and where (`system`). */
function outcomeUnknownStep(t: Translate, target?: string, system?: string): string {
  const whereZh = system !== undefined ? `系统「${system}」` : '目标系统';
  const whereEn = system !== undefined ? `the system "${system}"` : 'the target system';
  const whatZh =
    target !== undefined ? ` ${target}${target.endsWith('）') ? '' : ' '}是否已生效` : '它是否生效';
  return t(
    `这个动作可能已经执行，也可能没有，平台无法确认。不要直接重试：先到${whereZh}核对${whatZh}，再决定要不要重新发起。`,
    `This action may or may not have run, and the platform cannot tell which. Do not just retry: check on ${whereEn} whether ${target ?? 'it'} took effect, then decide whether to request it again.`,
  );
}

/** The error's short title in the viewer's language. Known codes use the curated tables; an
 *  unknown code reads `出错了` in Chinese (the raw code is shown next to it either way) and the
 *  derived English label in English. */
export function localizedErrorTitle(described: ErrorDescription, t: Translate): string {
  const zh = ownEntry(CODE_TITLES_ZH, described.code);
  return t(zh ?? '出错了', described.title);
}

/** The bilingual sentence for a transport failure the browser itself reported (`fetch` threw, so
 *  the text is the browser's own English such as "Failed to fetch"), or for a body that was not
 *  the kernel's JSON (usually a proxy or gateway error page). `null` for anything else — kernel
 *  codes are `lib/platform-errors.ts`'s job. The raw text stays visible as the banner's muted line. */
export function transportErrorMessage(err: unknown, t: Translate): string | null {
  if (!(err instanceof HttpError)) return null;
  if (err.kind === 'network') {
    return t(
      '浏览器没有收到控制台服务的答复。检查网络连接，或确认服务正在运行；如果这是一次修改，它可能已经生效，恢复后先看看结果，再决定要不要重做',
      'The browser got no answer from the console service. Check the network connection or that the service is running; if this was a change, it may have taken effect, so once it is back, check the result before doing it again',
    );
  }
  if (err.kind === 'invalid_response') {
    return t(
      '控制台服务返回的内容无法识别，可能是中间的代理或网关返回了错误页。稍后重试，仍然出现请查看服务日志',
      'The console service returned something unrecognizable, probably an error page from a proxy or gateway in between. Retry shortly; if it persists, check the service logs',
    );
  }
  return null;
}

/** Legacy 336 (review #493, recorded in #605): which of HTTP's codes a WS `UPSTREAM_ERROR`
 *  (-32014) stands for, read off the kernel's message (`interfaces/ws/rpc.ts`): a manifest fetch
 *  says `<capability>: failed to fetch manifestSource …` (`ConnectionManifestFetchError`), a gate
 *  timeout `gatekeeper client: <path> timed out after <n>ms` (`GatekeeperTimeoutError`), and a gate
 *  error starts with the gate's own code instead. Legacy 700: the client's own 424
 *  `target_refused` starts with that code and the client's `not sent` prefix. Over HTTP a gate's
 *  answer coded `target_refused` stays a 502 `gatekeeper_error` (`gateRefusalOf`); over WS both are
 *  -32014, so a gate whose message copies the client's wording reads as the client's refusal —
 *  only this copy changes (the raw text stays in the technical details, nothing acts on it).
 *  Anything else keeps the copy that fits all. */
const MANIFEST_FETCH_FAILED_MESSAGE = /^[^\s:]+: failed to fetch manifestSource\b/;
const GATEKEEPER_TIMEOUT_MESSAGE = /^gatekeeper client: \S+ timed out after \d+ ?ms\b/;
const TARGET_REFUSED_MESSAGE = /^target_refused: gatekeeper client: \S+ not sent — /;

/** C-005: the refusals of a message's files the kernel sends over WS as `<code>: <message>` under
 *  -32602 / -32011 (`interfaces/ws/rpc.ts` `attachmentErrorOverWs`), which a code number alone
 *  cannot tell apart. */
const WS_CODED_ATTACHMENT_ERRORS: ReadonlySet<string> = new Set([
  'too_many_files',
  'too_large',
  'attachment_not_ready',
  'attachment_removed',
  'attachment_already_sent',
]);

function wsCodedAttachmentError(err: RpcError): string | undefined {
  if (err.code !== -32602 && err.code !== -32011) return undefined;
  const coded = /^([a-z_]+): /.exec(err.message)?.[1];
  return coded !== undefined && WS_CODED_ATTACHMENT_ERRORS.has(coded) ? coded : undefined;
}

/** C-005: a refusal of a chat file — an attachment call's, or a message's that carried files — in
 *  `lib/attachments`' words. Not `quota_exceeded` or `evaluation_content_withheld`, which other
 *  calls answer too and have their own sentences; an upload's refusal is the chat page's own
 *  (`useAttachmentDraft`). */
function attachmentRefusalMessage(
  err: unknown,
  described: ErrorDescription,
  t: Translate,
): string | null {
  const code = described.code;
  if (code === 'quota_exceeded' || code === 'evaluation_content_withheld') return null;
  if (err instanceof RpcError) {
    if (!WS_CODED_ATTACHMENT_ERRORS.has(code) || !isAttachmentErrorCode(code)) return null;
    // A message's `too_large` is its files together (`maxBytesPerMessage`), not one file's limit.
    return code === 'too_large'
      ? messageTooLargeText(undefined, t)
      : attachmentErrorText(code, undefined, t);
  }
  if (err instanceof HttpError && err.kind === 'capability_error' && isAttachmentErrorCode(code)) {
    if (code === 'too_large') {
      const limit = err.details?.limitBytes;
      return messageTooLargeText(
        typeof limit === 'number' && Number.isFinite(limit) ? limit : undefined,
        t,
      );
    }
    return attachmentErrorText(code, err.details, t);
  }
  return null;
}

function upstreamCodeName(message: string): string {
  if (MANIFEST_FETCH_FAILED_MESSAGE.test(message)) return 'manifest_fetch_failed';
  if (GATEKEEPER_TIMEOUT_MESSAGE.test(message)) return 'gatekeeper_timeout';
  if (TARGET_REFUSED_MESSAGE.test(message)) return 'target_refused';
  return 'gatekeeper_error';
}

/** The kernel's `PrincipalOperationRefusedError` reasons, sent as 409 `conflict` with
 *  `details.reason`. */
const PRINCIPAL_REFUSAL_REASONS: ReadonlySet<string> = new Set<string>(
  PRINCIPAL_REFUSAL_REASON_VALUES,
);

/** A member-management refusal's own reason as the code to show, so it reads as what it is rather
 *  than a generic conflict; `undefined` for any other `conflict` (or a kernel too old to send it). */
function principalRefusalCode(err: HttpError): string | undefined {
  if (err.code !== 'conflict') return undefined;
  const reason = err.details?.reason;
  return typeof reason === 'string' && PRINCIPAL_REFUSAL_REASONS.has(reason) ? reason : undefined;
}

export function describeError(err: unknown): ErrorDescription {
  if (err instanceof HttpError) {
    const code =
      err.kind === 'capability_error'
        ? (principalRefusalCode(err) ?? err.code ?? 'unknown')
        : err.kind;
    return {
      code,
      title: ownEntry(CODE_TITLES, code) ?? titleFromCode(code),
      message: err.message,
    };
  }
  // The model proxy's admin API (lib/llm-admin.ts) has its own stable codes.
  if (err instanceof LlmAdminError) {
    return {
      code: err.code,
      title: ownEntry(CODE_TITLES, err.code) ?? 'Model proxy error',
      message: err.message,
    };
  }
  // The console's own sentence (lib/localized-error); `presentError` shows it as the body.
  if (err instanceof LocalizedError) {
    return {
      code: err.code,
      title: ownEntry(CODE_TITLES, err.code) ?? titleFromCode(err.code),
      message: err.message,
    };
  }
  if (err instanceof TurnAlreadyRunningError) {
    return {
      code: 'turn_already_running',
      title: CODE_TITLES.turn_already_running ?? 'Busy',
      message: err.message,
    };
  }
  if (err instanceof RpcError) {
    const code =
      err.code === -32014
        ? upstreamCodeName(err.message)
        : (wsCodedAttachmentError(err) ?? ownEntry(RPC_CODE_NAMES, err.code) ?? `rpc_${err.code}`);
    return {
      code,
      title: ownEntry(CODE_TITLES, code) ?? titleFromCode(code),
      message: err.message,
    };
  }
  const message = errorMessage(err);
  if (/^WsClient: /.test(message)) {
    return { code: 'connection_closed', title: 'Connection closed', message };
  }
  return { code: 'unknown', title: 'Error', message };
}

/** Whether `err` is the kernel's 403 (role/scope) — used to hide owner-/operator-only affordances
 *  rather than keep offering a button that can only fail. */
export function isForbiddenError(err: unknown): boolean {
  return describeError(err).code === 'forbidden';
}

/** The kernel could not read what it was given (400 `invalid_params`) — for a read by an id that came
 *  from the address, a link that lost part of it. */
export function isInvalidParamsError(err: unknown): boolean {
  return describeError(err).code === 'invalid_params';
}

/** #1198 UX P2: a member-management refusal with this `details.reason` (`principalRefusalCode`). */
export function isPrincipalRefusal(err: unknown, reason: PrincipalRefusalReason): boolean {
  return err instanceof HttpError && err.kind === 'capability_error'
    ? principalRefusalCode(err) === reason
    : false;
}

/** Review #493 on #583: the Operation draft acted on was revised in place since it was read
 *  (`draftDigest`) — nothing was written, and the reader needs the current one. */
export function isDraftChangedError(err: unknown): boolean {
  return describeError(err).code === 'draft_changed';
}

/** Legacy 742: `publish_worker_definition` named a draft below the family's published head
 *  (`draft_superseded`) — nothing was published, and the page needs the newer published version. */
export function isDraftSupersededError(err: unknown): boolean {
  return describeError(err).code === 'draft_superseded';
}

/** Legacy 300: a publish / install named the version the reader reviewed, and a newer one is there
 *  now (`version_changed`) — nothing was written, and the reader needs the current one. */
export function isVersionChangedError(err: unknown): boolean {
  return describeError(err).code === 'version_changed';
}

/** S10 E3-3a: a Skill publish refused because the draft's evaluation evidence moved on after it
 *  was reviewed — another evaluation ended (`evaluation_changed`) or one runs now
 *  (`draft_evaluating`). Nothing was published; the evidence is read again. */
export function isEvidenceMovedError(err: unknown): boolean {
  const code = describeError(err).code;
  return code === 'evaluation_changed' || code === 'draft_evaluating';
}

/** `gatekeeper_timeout` → `Gatekeeper timeout` for codes this file has no curated title for. */
function titleFromCode(code: string): string {
  const words = code.replace(/[_-]+/g, ' ').trim();
  return words.length === 0 ? 'Error' : words.charAt(0).toUpperCase() + words.slice(1);
}
