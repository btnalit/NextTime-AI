import type {
  PlatformWorkspaceWire,
  PurgeUserSkipReasonWire,
  PurgeWorkspaceReasonWire,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';
import { ownEntry } from './own.js';
import { hrefs } from './router.js';

// -------------------------------------------------------------------------------------------
// S6-A A1 / A6 (docs/console-completion-plan.md §4 "Workspace 生命周期", §5.2, §12 决定 3): the
// purge plane's pure helpers — retention arithmetic, the "acceptance residue" predicate the
// workspaces page and the overview banner share, the hash query that preselects it, and the
// bilingual copy for `purge_workspace` / `purge_user` results. Every time-dependent function
// takes `now` (the `lib/format.ts` convention) so tests are deterministic.
// -------------------------------------------------------------------------------------------

/** §12 决定 3: a disabled workspace becomes purgeable after 7 days — the same 7 days as the
 *  ephemeral TTL. The kernel (`application/platform/purge-workspace.ts` `PURGE_RETENTION_DAYS`)
 *  is authoritative; this mirror only drives the "N 天后可清除" hint. */
export const WORKSPACE_PURGE_RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PurgeRetention {
  /** Epoch ms at which `purge_workspace` accepts the row; `null` when it already does (retention
   *  elapsed, or `disabledAt === null` — disabled before migration core 0030, §12 决定 3). */
  readonly purgeableAt: number | null;
  /** Whole days still to wait (rounded up); `0` when purgeable now. */
  readonly daysRemaining: number;
}

/** The retention clock of a **disabled** workspace. Pass `disabledAt` straight from the wire. */
export function purgeRetention(
  disabledAt: string | null,
  now: number = Date.now(),
): PurgeRetention {
  if (disabledAt === null) return { purgeableAt: null, daysRemaining: 0 };
  const disabledMs = new Date(disabledAt).getTime();
  if (Number.isNaN(disabledMs)) return { purgeableAt: null, daysRemaining: 0 };
  const purgeableAt = disabledMs + WORKSPACE_PURGE_RETENTION_DAYS * DAY_MS;
  if (purgeableAt <= now) return { purgeableAt: null, daysRemaining: 0 };
  return { purgeableAt, daysRemaining: Math.ceil((purgeableAt - now) / DAY_MS) };
}

/** Whole days since `disabledAt`; `null` when the platform has no record of when that was. */
export function daysDisabled(disabledAt: string | null, now: number = Date.now()): number | null {
  if (disabledAt === null) return null;
  const since = now - new Date(disabledAt).getTime();
  return Number.isNaN(since) ? null : Math.max(0, Math.floor(since / DAY_MS));
}

type LifecycleRow = Pick<PlatformWorkspaceWire, 'status' | 'purpose' | 'expiresAt'>;

/** An ephemeral workspace whose `expiresAt` has passed — purgeable whatever its status (the S5.3
 *  `--expired` contract, mirrored in the kernel's `assessPurgeEligibility`). */
export function isExpiredEphemeral(row: LifecycleRow, now: number = Date.now()): boolean {
  if (row.purpose !== 'ephemeral' || row.expiresAt === null) return false;
  const expiresMs = new Date(row.expiresAt).getTime();
  return !Number.isNaN(expiresMs) && expiresMs < now;
}

/**
 * "验收残留" (§5.9 principle 2's grey bucket, the overview banner, the workspaces page's residue
 * preset): a disabled workspace **or** an expired ephemeral one — exactly what the page's default
 * view (`{status:'active', includeExpired:false}`) hides. Not expressible as one `list_workspaces`
 * filter (disabled ∪ expired-but-still-active), hence a client-side predicate over the unfiltered
 * list.
 */
export function isResidueWorkspace(row: LifecycleRow, now: number = Date.now()): boolean {
  return row.status === 'disabled' || isExpiredEphemeral(row, now);
}

/**
 * The hash query the overview banner appends to the workspaces route so the page opens with the
 * residue preset: `#/platform/workspaces?residue=1`. `readResiduePreset` parses it back from a
 * `window.location.hash` (query first, then the page's own defaults) — the page reads it once on
 * mount; the plain route without a query is the default view. `lib/router.ts` must let the query
 * through (`routeFromHash` matches the path part; see this lane's report).
 */
export const WORKSPACES_RESIDUE_QUERY = 'residue';

export function residueWorkspacesHref(): string {
  return `${hrefs.platformWorkspaces()}?${WORKSPACES_RESIDUE_QUERY}=1`;
}

export function readResiduePreset(hash: string): boolean {
  const query = hash.indexOf('?');
  if (query === -1) return false;
  return new URLSearchParams(hash.slice(query + 1)).get(WORKSPACES_RESIDUE_QUERY) === '1';
}

/** Why `purge_workspace` accepts the workspace (`PurgeWorkspaceResultWire.reason`). A pure helper
 *  (S8 W1-A10 i18n remainder) — takes `t` from its caller. */
export function purgeWorkspaceReasonLabel(reason: PurgeWorkspaceReasonWire, t: Translate): string {
  const entry = PURGE_WORKSPACE_REASON_LABELS[reason];
  return t(entry.zh, entry.en);
}

const PURGE_WORKSPACE_REASON_LABELS: Readonly<
  Record<PurgeWorkspaceReasonWire, { readonly zh: string; readonly en: string }>
> = {
  disabled_retention_elapsed: {
    zh: `已停用满 ${WORKSPACE_PURGE_RETENTION_DAYS} 天`,
    en: `Disabled for ${WORKSPACE_PURGE_RETENTION_DAYS}+ days`,
  },
  ephemeral_expired: { zh: '临时工作区已到期', en: 'Temporary workspace past its expiry' },
};

/** `PurgeWorkspaceResultWire.counts` keys — the workspace-scoped tables, camel-cased by the kernel
 *  (`wireTableKey`). The cascade order of §4 first, then the rest alphabetically; a table this map
 *  does not know (the kernel derives the set from the schema) falls back to its humanized key so
 *  nothing is hidden. The wire types `counts` as a plain string record, so `tsc` cannot hold this
 *  map to the schema: `platform-workspaces.test.ts` does, reading every table with a
 *  `workspace_id` column out of the kernel's migrations (legacy 337). */
const PURGE_COUNT_LABELS = {
  capabilityHandles: { zh: '会话凭证', en: 'Session credentials' },
  sessions: { zh: '会话', en: 'Sessions' },
  tasks: { zh: '任务', en: 'Tasks' },
  workerRuns: { zh: 'Worker 运行', en: 'Worker runs' },
  // Legacy 155 (task/0016).
  workerRunToolCalls: { zh: 'Worker 运行的工具调用', en: 'Worker runs’ tool calls' },
  goalRuns: { zh: '目标运行', en: 'Goal runs' },
  planRevisions: { zh: '计划版本', en: 'Plan revisions' },
  stepRuns: { zh: '步骤运行', en: 'Step runs' },
  goalAcceptanceChecks: { zh: '目标验收检查', en: 'Goal acceptance checks' },
  stepAcceptanceChecks: { zh: '步骤验收检查', en: 'Step acceptance checks' },
  goalAbsenceBaselines: {
    zh: '不存在检查的事先查看',
    en: 'Absence checks’ looks beforehand',
  },
  // RS2 (goal/0029).
  goalCheckBaselines: { zh: '验收检查的事先查看', en: 'Acceptance checks’ looks beforehand' },
  goalStepTrialApprovals: { zh: '步骤试用批准', en: 'Step trial approvals' },
  // S11 GO9a (goal/0014).
  goalPlannerDelegations: { zh: '目标规划器授权', en: 'Goal planner leaves' },
  goalPlanningRounds: { zh: '规划轮次', en: 'Planning rounds' },
  // S11 GO18 (goal/0019).
  goalReviewAssessments: { zh: '目标评审的打分结果', en: 'Goal review assessments' },
  // RS3 (goal/0027): records, not goals — one goal may have been marked, taken back and marked again.
  goalRefutations: { zh: '目标标为没达成的记录', en: 'Records of goals marked as not achieved' },
  // GO19a (goal/0028): one per time a checkpoint asked, not one per checkpoint.
  stepApprovals: { zh: '检查点等人决定的记录', en: 'Checkpoint decision requests' },
  chats: { zh: '对话', en: 'Chats' },
  chatMessages: { zh: '消息', en: 'Messages' },
  activities: { zh: '活动', en: 'Activities' },
  decisions: { zh: '决策', en: 'Decisions' },
  conflicts: { zh: '冲突', en: 'Conflicts' },
  links: { zh: '关系', en: 'Links' },
  objects: { zh: '对象', en: 'Objects' },
  sources: { zh: '来源', en: 'Sources' },
  observations: { zh: '观测', en: 'Observations' },
  evidence: { zh: '证据', en: 'Evidence' },
  auditRecords: { zh: '审计记录', en: 'Audit records' },
  principals: { zh: '成员', en: 'Accounts' },
  // Legacy 337: the tables §4 does not order, under the names the console uses for them elsewhere
  // (capability labels, the navigation, the quota and profile pages).
  actionRequestReconcileChecks: { zh: '平台核对记录', en: 'Platform reconcile checks' },
  actionRequests: { zh: '动作请求', en: 'Action requests' },
  agentPolicies: { zh: '工作区策略', en: 'Agent policies' },
  agentProfiles: { zh: '智能体配置', en: 'Agent profiles' },
  // C-005 AT1 (migrations/core/0067): the files people put into their Chats — each file, the
  // bytes it holds (one row per distinct content of an uploader) and the text read from it.
  attachmentContents: { zh: '对话附件的内容', en: 'Attachment contents' },
  attachmentSegments: { zh: '从对话附件读出的文本段', en: 'Text segments read from attachments' },
  // C-005 AT4c (migrations/core/0069): a PDF's pages and a table's worksheets, read with the text.
  attachmentUnits: { zh: '对话附件的页与工作表', en: 'Attachment pages and worksheets' },
  attachments: { zh: '对话附件', en: 'Chat attachments' },
  capabilityGrants: { zh: '授权', en: 'Grants' },
  // S11 P1 (migrations/governance/0025): what each module install / upgrade changed — the names
  // 能力包 · 安装记录 uses (one 安装记录 per install or upgrade, its 改动项 under it).
  changeItems: { zh: '安装记录里的改动项', en: 'Install record changes' },
  changeSegments: { zh: '安装记录', en: 'Install records' },
  // S11 AA3b (migrations/governance/0032): what an admin agent proposed from a trial workspace —
  // the names the capability labels use (one 管理员提案; its 工作区部分, one per workspace it is
  // addressed to, and at most one 平台部分 — AA3c-1).
  adminProposals: { zh: '管理员提案', en: 'Admin proposals' },
  adminProposalSegments: { zh: '管理员提案的各部分', en: 'Admin proposal parts' },
  // S11 AA4c-1 (migrations/governance/0036): in a trial workspace, the workspaces each
  // administrator's admin agent may propose to.
  adminAgentTargets: { zh: '管理员智能体的目标工作区', en: 'Admin agent targets' },
  connectionRequests: { zh: '连接申请', en: 'Connection requests' },
  // Legacy 711 (migrations/core/0058): one row per connection secret issued (its salt, never the
  // secret) — the name 连接密钥 has everywhere else.
  connectionSecretIssuances: { zh: '连接密钥的签发记录', en: 'Connection secret issuances' },
  draftRejections: { zh: '草稿被拒绝的记录', en: 'Draft rejections' },
  // S10 E3-1a / E3-1b / E3-2a / E3-2b / E3-2c (migrations/worker/0007–0011): the names 治理 → 评测
  // uses.
  evalCases: { zh: '评测用例', en: 'Evaluation cases' },
  evalDraftEvaluations: { zh: '草稿评测', en: 'Draft evaluations' },
  evalFixtureGates: { zh: '用例集的模拟系统', en: 'Suite test systems' },
  evalRuns: { zh: '评测运行', en: 'Evaluation runs' },
  evalSealHits: { zh: '评测防泄漏拦截记录', en: 'Evaluation seal refusals' },
  evalSealHolds: { zh: '评测防泄漏暂停', en: 'Evaluation seal pauses' },
  evalSuiteChanges: { zh: '用例集变更记录', en: 'Suite history entries' },
  evalSuites: { zh: '用例集', en: 'Evaluation suites' },
  evalTrialCalls: { zh: '评测试跑的模拟调用', en: 'Evaluation simulated calls' },
  evalTrials: { zh: '评测试跑', en: 'Evaluation trials' },
  // Legacy 701 (migrations/core/0057): the names the capability labels use.
  gateAddressChanges: { zh: '门地址申请', en: 'Gate address changes' },
  gatekeeperPolicies: { zh: '按门的审批规则', en: 'Per-gate approval rules' },
  llmUsage: { zh: '模型用量记录', en: 'Model usage records' },
  // CB7 (migrations/linkage/0004): each person's in-app notifications.
  notifications: { zh: '站内通知', en: 'Notifications' },
  ontologyFamilies: { zh: '本体的名字', en: 'Ontology family names' },
  ontologyVersions: { zh: '本体版本', en: 'Ontology versions' },
  outbox: { zh: '待投递事件', en: 'Outbox events' },
  pendingContextItems: { zh: '待告知智能体的事项', en: 'Pending context items' },
  policies: { zh: '审批规则', en: 'Approval rules' },
  procedures: { zh: '流程', en: 'Procedures' },
  quotas: { zh: '配额', en: 'Quotas' },
  skills: { zh: 'Skill', en: 'Skills' },
  // Legacy 967 stage 3, W3-1 (migrations/task/0020): whether a Task that handed off unfinished
  // work stopped near its token budget, judged once.
  taskHandoffJudgments: { zh: '任务交接时的预算判定', en: 'Task handoff budget checks' },
  // C-006 TR2 (migrations/goal/0021): scheduled tasks, their revisions and runs.
  triggerRevisions: { zh: '定时任务的修订', en: 'Scheduled task revisions' },
  triggerRuns: { zh: '定时任务的运行记录', en: 'Scheduled task runs' },
  triggers: { zh: '定时任务', en: 'Scheduled tasks' },
  turnOutcomes: { zh: '对话结果标记', en: 'Turn outcomes' },
  turnProcedureClaims: { zh: '流程使用记录', en: 'Procedure usage records' },
  workerDefinitionDerivations: { zh: 'Worker 定义的来历', en: 'Worker definition origins' },
  workerDefinitions: { zh: 'Worker 定义', en: 'Worker definitions' },
  workerRunSkills: { zh: 'Skill 使用记录', en: 'Skill usage records' },
  workerRunSkillReads: { zh: 'Skill 正文读取记录', en: 'Skill text read records' },
  workspaceGateLinks: { zh: '已启用的门实例', en: 'Enabled gate instances' },
  workspaceSelfConnections: { zh: '自己接入的门', en: 'Self-connected gates' },
  workspaceGateDetachments: { zh: '断开系统的记录', en: 'Disconnected-system records' },
} as const satisfies Readonly<Record<string, { readonly zh: string; readonly en: string }>>;

export type PurgeCountKey = keyof typeof PURGE_COUNT_LABELS;

/** Whether `key` has its own label (else `purgeCountLabel` humanizes it). */
export function isLabelledPurgeCountKey(key: string): key is PurgeCountKey {
  return ownEntry(PURGE_COUNT_LABELS, key) !== undefined;
}

export function purgeCountLabel(key: string, t: Translate): string {
  const known = ownEntry(PURGE_COUNT_LABELS, key);
  if (known !== undefined) return t(known.zh, known.en);
  const words = key
    .replace(/([A-Z])/g, ' $1')
    .trim()
    .toLowerCase();
  return words.length > 0 ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

/** Why `purge_user` skipped one of the requested users (`PurgeUserOutcomeWire.reason`), as the
 *  dialog reports it next to the row. Typed on the wire enum so a new kernel reason fails `tsc`
 *  here until it has copy. A pure helper (S8 W1-A10 i18n remainder) — takes `t` from its caller. */
export function purgeUserSkipReasonLabel(reason: PurgeUserSkipReasonWire, t: Translate): string {
  const entry = PURGE_USER_SKIP_REASON_LABELS[reason];
  return t(entry.zh, entry.en);
}

const PURGE_USER_SKIP_REASON_LABELS: Readonly<
  Record<PurgeUserSkipReasonWire, { readonly zh: string; readonly en: string }>
> = {
  user_not_found: { zh: '找不到该用户', en: 'No such user' },
  activated: {
    zh: '已设置密码，是真实账户（应停用而不是清理）',
    en: 'Has a password — a real account; disable it instead',
  },
  platform_admin: { zh: '平台管理员', en: 'A platform administrator' },
  has_sessions: { zh: '曾登录过控制台', en: 'Has signed in to the console' },
  active_membership: {
    zh: '仍有未停用的成员资格（先移除，或清除其工作区）',
    en: 'Still holds a non-disabled membership — remove it, or purge the workspace',
  },
  referenced: {
    zh: '被审计或设置引用（审计只增不减）',
    en: 'Referenced by an audit or settings row — audit only grows',
  },
};
