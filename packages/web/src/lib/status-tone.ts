import type {
  ActionRequestStatus,
  AdminProposalSegmentStatus,
  AdminProposalStatus,
  BlastRadius,
  ChangeItemState,
  ChangeSegmentStatus,
  ConnectionRequestStatus,
  ConnectorModeWire,
  DraftEvaluationStageStatus,
  DraftEvaluationVerdict,
  DraftOrigin,
  GateInstanceStatusWire,
  GateTrustWire,
  GoalAcceptanceCheckKind,
  GoalAcceptanceCheckStatus,
  GoalOutcome,
  GoalRunStatus,
  GrantStatus,
  ObjectiveOutcome,
  OperationMode,
  PackInstallStatus,
  PackRequirementState,
  PiDriftStatusWire,
  PlanRevisionStatus,
  PlanningRoundStatus,
  PlatformBackupStatusWire,
  PlatformChangeSegmentStatus,
  PlatformRoleWire,
  PlatformUpdateFeedStatusWire,
  PublishableStatus,
  Role,
  SkillPublishCandidateState,
  StepApprovalStatus,
  StepRunStatus,
  TaskStatus,
  TriggerRevisionStatus,
  TriggerRunOutcome,
  TriggerStatus,
  UserStatusWire,
  WorkerRunStatus,
  WorkspacePurposeWire,
  WorkspaceStatusWire,
} from '@nexttime/shared';
import {
  ACTION_REQUEST_STATUS_VALUES,
  ADMIN_PROPOSAL_SEGMENT_STATUS_VALUES,
  ADMIN_PROPOSAL_STATUS_VALUES,
  BLAST_RADIUS_VALUES,
  CHANGE_ITEM_STATE_VALUES,
  CHANGE_SEGMENT_STATUS_VALUES,
  CONNECTION_REQUEST_STATUS_VALUES,
  ConnectorModeWireSchema,
  DRAFT_EVALUATION_STAGE_STATUS_VALUES,
  DRAFT_EVALUATION_VERDICT_VALUES,
  DRAFT_ORIGIN_VALUES,
  GOAL_ACCEPTANCE_CHECK_STATUS_VALUES,
  GOAL_OUTCOME_VALUES,
  GOAL_RUN_STATUS_VALUES,
  GRANT_STATUS_VALUES,
  GateHealthWireSchema,
  GateInstanceStatusWireSchema,
  GateTrustWireSchema,
  OBJECTIVE_OUTCOME_VALUES,
  OPERATION_MODE_VALUES,
  OperationSummaryWireSchema,
  PACK_INSTALL_STATUS_VALUES,
  PACK_REQUIREMENT_STATE_VALUES,
  PLANNING_ROUND_STATUS_VALUES,
  PLAN_REVISION_STATUS_VALUES,
  PLATFORM_CHANGE_SEGMENT_STATUS_VALUES,
  PUBLISHABLE_STATUS_VALUES,
  PiDriftStatusWireSchema,
  PlatformBackupStatusWireSchema,
  PlatformRoleWireSchema,
  PlatformUpdateFeedStatusWireSchema,
  ROLE_VALUES,
  SKILL_PUBLISH_CANDIDATE_STATE_VALUES,
  STEP_APPROVAL_STATUS_VALUES,
  STEP_RUN_STATUS_VALUES,
  ServiceHealthWireSchema,
  TASK_STATUS_VALUES,
  TRIGGER_REVISION_STATUS_VALUES,
  TRIGGER_RUN_OUTCOME_VALUES,
  TRIGGER_STATUS_VALUES,
  UserStatusWireSchema,
  WORKER_RUN_STATUS_VALUES,
  WorkspacePurposeWireSchema,
  WorkspaceStatusWireSchema,
} from '@nexttime/shared';
import {
  ACTION_REQUEST_TONES,
  AUTO_APPROVABLE_TONES,
  AUTO_APPROVABLE_VALUES,
  BLAST_RADIUS_TONES,
  OPERATION_MODE_TONES,
} from './approval-tones.js';
import type { Translate } from './i18n.js';

/**
 * lib/status-tone: the one status → visual-tone map per state machine, keyed by the enums
 * `@nexttime/shared` (`enums.ts`, and for the platform plane the `wire/platform.ts` Zod enums —
 * their `.options` are the runtime arrays). Every map is typed `Record<<Status>, ChipStyle>`, so a
 * state added to the kernel's enum fails `tsc` here until it is given a tone — and
 * `StatusChip.test.tsx` walks the runtime value arrays so the same holds at test time. No status
 * string is hand-typed anywhere in the UI: components pass the wire value through
 * `statusChipStyle(machine, value)` and get back tone + label.
 *
 * Tones follow docs/console-completion-plan.md §5.9 principle 2 — one colour, one meaning:
 *   observe (teal)   — read-only reach: `OperationMode.observe`
 *   warn (amber)     — in flight / pending a human / medium impact / `warn` enforcement
 *   danger (red)     — high impact, irreversible, rejected, conflict, failed, unreachable, purge
 *   ok (green)       — executed, published, healthy, active, vetted
 *   info (blue)      — system / proposal / production / default / platform-run
 *   neutral (grey)   — archived, superseded, disabled, acceptance residue, untested, unknown
 *   accent           — the caller's own elevated standing (owner, platform admin) — a "you can
 *                      act here" mark, the same blue family as links
 * S6-A0 (C17) extended the machines to the platform plane: user status, workspace status and
 * purpose, gate-instance status / health / trust, connector mode, service health, platform role,
 * and the two governance scalars every ActionRequest carries (operation mode, blast radius).
 */

// C-003: the approval-decision tables live in `lib/approval-tones` (on the credentials seat's
// review rule); re-exported so every existing import keeps working.
export {
  ACTION_REQUEST_TONES,
  AUTO_APPROVABLE_TONES,
  AUTO_APPROVABLE_VALUES,
  type AutoApprovableDisplay,
  BLAST_RADIUS_TONES,
  OPERATION_MODE_TONES,
} from './approval-tones.js';

// The chip types live in `lib/chip-style` so `lib/approval-tones` can use them without importing
// this file back (no cycle); re-exported here for every existing import.
import type { ChipStyle, Tone } from './chip-style.js';
export type { ChipStyle, Tone };

/** S8 W1-A10 (audit S14): the one place a `ChipStyle.label` (bilingual or plain) is resolved to
 *  the text for the active language — `StatusChip` and `lib/labels.ts`'s enum-label helpers both
 *  read through this instead of duplicating the `typeof label === 'string'` check. */
export function labelText(style: Pick<ChipStyle, 'label'>, t: Translate): string {
  return typeof style.label === 'string' ? style.label : t(style.label.zh, style.label.en);
}

export type StatusMachine =
  | 'actionRequest'
  | 'task'
  | 'workerRun'
  | 'connectionRequest'
  | 'publishable'
  | 'grant'
  | 'role'
  | 'operationMode'
  | 'blastRadius'
  | 'autoApprovable'
  | 'userStatus'
  | 'workspaceStatus'
  | 'workspacePurpose'
  | 'gateInstance'
  | 'gateHealth'
  | 'gateTrust'
  | 'connectorMode'
  | 'serviceHealth'
  | 'platformRole'
  | 'piDrift'
  | 'backupFreshness'
  | 'updateFeed'
  | 'objectiveOutcome'
  | 'goalOutcome'
  | 'selfConnection'
  | 'changeSegment'
  | 'adminProposalSegment'
  | 'adminProposal'
  | 'platformChangeSegment'
  | 'changeItemState'
  | 'packInstall'
  | 'goalRun'
  | 'stepRun'
  | 'stepApproval'
  | 'goalCheck'
  | 'planRevision'
  | 'planningRound'
  | 'packRequirement'
  | 'evalTrial'
  | 'evalAssertion'
  | 'draftEvaluation'
  | 'draftEvaluationStage'
  | 'skillPublishCandidate'
  | 'draftOrigin'
  | 'operationOrigin'
  | 'trigger'
  | 'triggerRun'
  | 'triggerRevision';

export const TASK_TONES: Readonly<Record<TaskStatus, ChipStyle>> = {
  created: { tone: 'neutral', label: { zh: '已创建', en: 'Created' } },
  queued: { tone: 'neutral', label: { zh: '排队中', en: 'Queued' } },
  running: { tone: 'info', label: { zh: '运行中', en: 'Running' }, live: true },
  waiting_approval: {
    tone: 'warn',
    label: { zh: '等待审批', en: 'Waiting approval' },
    live: true,
  },
  completed: { tone: 'ok', label: { zh: '已完成', en: 'Completed' } },
  failed: { tone: 'danger', label: { zh: '已失败', en: 'Failed' } },
  cancelled: { tone: 'neutral', label: { zh: '已取消', en: 'Cancelled' } },
};

export const WORKER_RUN_TONES: Readonly<Record<WorkerRunStatus, ChipStyle>> = {
  provisioning: { tone: 'neutral', label: { zh: '准备中', en: 'Provisioning' }, live: true },
  running: { tone: 'info', label: { zh: '运行中', en: 'Running' }, live: true },
  suspended: { tone: 'warn', label: { zh: '已挂起', en: 'Suspended' } },
  terminated: { tone: 'neutral', label: { zh: '已终止', en: 'Terminated' } },
};

export const CONNECTION_REQUEST_TONES: Readonly<Record<ConnectionRequestStatus, ChipStyle>> = {
  requested: { tone: 'warn', label: { zh: '已申请', en: 'Requested' }, live: true },
  completed: { tone: 'ok', label: { zh: '已完成', en: 'Completed' } },
  cancelled: { tone: 'neutral', label: { zh: '已取消', en: 'Cancelled' } },
};

export const PUBLISHABLE_TONES: Readonly<Record<PublishableStatus, ChipStyle>> = {
  draft: { tone: 'neutral', label: { zh: '草稿', en: 'Draft' } },
  published: { tone: 'ok', label: { zh: '已发布', en: 'Published' } },
  deprecated: { tone: 'warn', label: { zh: '已弃用', en: 'Deprecated' } },
};

/** S3.11's CapabilityGrant (`enums.ts` `GRANT_STATUS_VALUES`) — the Access page's grant list. */
export const GRANT_TONES: Readonly<Record<GrantStatus, ChipStyle>> = {
  active: { tone: 'ok', label: { zh: '生效中', en: 'Active' } },
  revoked: { tone: 'danger', label: { zh: '已撤销', en: 'Revoked' } },
  expired: { tone: 'neutral', label: { zh: '已过期', en: 'Expired' } },
};

/** Not a lifecycle machine (a Role never "transitions"), but reusing the tone vocabulary keeps the
 *  Members page's role chip and the Sidebar's role badge visually consistent with every other
 *  status in the console rather than inventing a second color system. */
export const ROLE_TONES: Readonly<Record<Role, ChipStyle>> = {
  owner: { tone: 'accent', label: { zh: '所有者', en: 'Owner' } },
  operator: { tone: 'info', label: { zh: '操作员', en: 'Operator' } },
  builder: { tone: 'info', label: { zh: '构建者', en: 'Builder' } },
  auditor: { tone: 'neutral', label: { zh: '审计员', en: 'Auditor' } },
  member: { tone: 'neutral', label: { zh: '成员', en: 'Member' } },
};

// -------------------------------------------------------------------------------------------
// S6-A0 / C17: the governance scalars and the platform plane (docs/console-completion-plan.md
// §5.9 "StatusChip 扩到平台面枚举"). Runtime arrays come from the shared Zod enums' `.options`.
// -------------------------------------------------------------------------------------------

/** `pending_activation` is a *derived* display state (`UserWire.hasPassword === false` on an
 *  `active` user — a backfilled or password-less account; never a `list_users` filter value, see
 *  `PlatformUsersPage`'s own note). It is appended to the wire enum here so the users page can
 *  render all three through one chip; `deriveUserStatus` is the one place that derivation lives. */
export type UserDisplayStatus = UserStatusWire | 'pending_activation';
export const USER_STATUS_VALUES: readonly UserDisplayStatus[] = [
  ...UserStatusWireSchema.options,
  'pending_activation',
];
export const USER_STATUS_TONES: Readonly<Record<UserDisplayStatus, ChipStyle>> = {
  active: { tone: 'ok', label: { zh: '正常', en: 'Active' } },
  disabled: { tone: 'neutral', label: { zh: '已停用', en: 'Disabled' } },
  pending_activation: { tone: 'warn', label: { zh: '待激活', en: 'Pending activation' } },
};

export function deriveUserStatus(user: {
  readonly status: UserStatusWire;
  readonly hasPassword: boolean;
}): UserDisplayStatus {
  if (user.status === 'disabled') return 'disabled';
  return user.hasPassword ? 'active' : 'pending_activation';
}

export const WORKSPACE_STATUS_TONES: Readonly<Record<WorkspaceStatusWire, ChipStyle>> = {
  active: { tone: 'ok', label: { zh: '启用', en: 'Enabled' } },
  disabled: { tone: 'neutral', label: { zh: '已停用', en: 'Disabled' } },
};

/** `standard` is the production default (blue); `ephemeral` is acceptance residue (grey, §5.9);
 *  `admin_trial` (S11 AA3a) is a trial workspace — the admin agent's sandbox, whose results reach
 *  production only through a ChangePlan a person applies — amber, "pending a human". */
export const WORKSPACE_PURPOSE_TONES: Readonly<Record<WorkspacePurposeWire, ChipStyle>> = {
  standard: { tone: 'info', label: { zh: '常规', en: 'standard' } },
  ephemeral: { tone: 'neutral', label: { zh: '临时', en: 'temporary' } },
  admin_trial: { tone: 'warn', label: { zh: '试验', en: 'trial' } },
};

/** `awaiting_host` is derived: a hosted instance (`create_gate_instance`) the gate host has not
 *  taken over yet (`hosted && lastSeenAt === null`) — see `PlatformIntegrationsPage`. */
export type GateInstanceDisplayStatus = GateInstanceStatusWire | 'awaiting_host';
export const GATE_INSTANCE_STATUS_VALUES: readonly GateInstanceDisplayStatus[] = [
  ...GateInstanceStatusWireSchema.options,
  'awaiting_host',
];
export const GATE_INSTANCE_TONES: Readonly<Record<GateInstanceDisplayStatus, ChipStyle>> = {
  discovered: { tone: 'neutral', label: { zh: '未启用', en: 'Discovered' } },
  enabled: { tone: 'ok', label: { zh: '已启用', en: 'Enabled' } },
  disabled: { tone: 'neutral', label: { zh: '已禁用', en: 'Disabled' } },
  lost: { tone: 'warn', label: { zh: '失联', en: 'Lost' } },
  awaiting_host: {
    tone: 'warn',
    label: { zh: '等待宿主接管', en: 'Waiting for gate host' },
    live: true,
  },
};

export function deriveGateInstanceStatus(instance: {
  readonly status: GateInstanceStatusWire;
  readonly hosted: boolean;
  readonly lastSeenAt: string | null;
}): GateInstanceDisplayStatus {
  return instance.hosted && instance.lastSeenAt === null ? 'awaiting_host' : instance.status;
}

/** P0b: a gate a workspace connected itself (`list_self_connections`), derived from `suspendedAt`.
 *  `suspended` is the platform's cut-off (`suspend_self_connection`): every Operation of it is
 *  refused until an administrator resumes it — grey like every other "disabled" state. */
export type SelfConnectionDisplayStatus = 'active' | 'suspended';
export const SELF_CONNECTION_STATUS_VALUES: readonly SelfConnectionDisplayStatus[] = [
  'active',
  'suspended',
];
export const SELF_CONNECTION_TONES: Readonly<Record<SelfConnectionDisplayStatus, ChipStyle>> = {
  active: { tone: 'ok', label: { zh: '使用中', en: 'In use' } },
  suspended: { tone: 'neutral', label: { zh: '已暂停', en: 'Suspended' } },
};

export function deriveSelfConnectionStatus(connection: {
  readonly suspendedAt: string | null;
}): SelfConnectionDisplayStatus {
  return connection.suspendedAt === null ? 'active' : 'suspended';
}

type GateHealthWire = (typeof GateHealthWireSchema.options)[number];
export const GATE_HEALTH_TONES: Readonly<Record<GateHealthWire, ChipStyle>> = {
  ok: { tone: 'ok', label: { zh: '健康', en: 'Healthy' } },
  // Legacy 1185: it runs, and refuses some of its own Operations (`UnusableOperationsNotice`).
  misconfigured: { tone: 'warn', label: { zh: '配置不全', en: 'Misconfigured' } },
  unreachable: { tone: 'danger', label: { zh: '不可达', en: 'Unreachable' } },
  // #1394 UX P2: 「未授权」 also means "no Grant" (the systems checklist's 只读（未授权）), so one
  // row read 「只读（未授权） 未授权」; the gate refused the platform's credential, so say that.
  unauthorized: { tone: 'danger', label: { zh: '凭据被拒', en: 'Credentials rejected' } },
  unknown: { tone: 'neutral', label: { zh: '未知', en: 'Unknown' } },
};

/** MCP trust mark (design §6.3): `vetted` unlocks auto-approval of non-destructive tool calls. */
export const GATE_TRUST_TONES: Readonly<Record<GateTrustWire, ChipStyle>> = {
  byo: { tone: 'neutral', label: { zh: '自带', en: 'BYO' } },
  vetted: { tone: 'ok', label: { zh: '已审核', en: 'Vetted' } },
};

/** Connector three-state (design §6.3): `platform_preset` = the platform runs the instances and
 *  workspaces enable them one-click (published, green); `self_serve` = owners connect their own
 *  (the system default, blue); `disabled` = grey. */
export const CONNECTOR_MODE_TONES: Readonly<Record<ConnectorModeWire, ChipStyle>> = {
  disabled: { tone: 'neutral', label: { zh: '已禁用', en: 'Disabled' } },
  self_serve: { tone: 'info', label: { zh: '自助', en: 'Self-serve' } },
  platform_preset: { tone: 'ok', label: { zh: '平台预置', en: 'Platform preset' } },
};

type ServiceHealthStatus = (typeof ServiceHealthWireSchema.shape.status.options)[number];
export const SERVICE_HEALTH_TONES: Readonly<Record<ServiceHealthStatus, ChipStyle>> = {
  ok: { tone: 'ok', label: { zh: '健康', en: 'Healthy' } },
  degraded: { tone: 'warn', label: { zh: '降级', en: 'Degraded' } },
  down: { tone: 'danger', label: { zh: '不可用', en: 'Down' } },
  unknown: { tone: 'neutral', label: { zh: '未知', en: 'Unknown' } },
};

export const PLATFORM_ROLE_TONES: Readonly<Record<PlatformRoleWire, ChipStyle>> = {
  admin: { tone: 'accent', label: { zh: '平台管理员', en: 'Platform admin' } },
  user: { tone: 'neutral', label: { zh: '普通用户', en: 'User' } },
};

/** `platform_status`'s pi/runtime-image consistency check (design §9 P-C — never rendered as that
 *  codename, S8 W1-A10 / audit S14): `PlatformRuntimePage`'s pi-drift card. */
export const PI_DRIFT_TONES: Readonly<Record<PiDriftStatusWire, ChipStyle>> = {
  consistent: { tone: 'ok', label: { zh: '一致', en: 'Consistent' } },
  drifted: { tone: 'danger', label: { zh: '有漂移', en: 'Drifted' } },
  unknown: { tone: 'neutral', label: { zh: '未知', en: 'Unknown' } },
};

/** S10 E1: a Turn's or Task's objective outcome (`wire/attribution.ts`). No value at all is
 *  rendered by the caller as 未记录, not as a third tone here — "nobody said" is not an outcome. */
export const OBJECTIVE_OUTCOME_TONES: Readonly<Record<ObjectiveOutcome, ChipStyle>> = {
  achieved: { tone: 'ok', label: { zh: '达成', en: 'Achieved' } },
  not_achieved: { tone: 'danger', label: { zh: '未达成', en: 'Not achieved' } },
};

/** C-006 TR3b: how a goal ended (`GoalRunWire.outcome`) — a verdict, or `reported` (已汇报): a
 *  scheduled task's read-only run that ended when its steps were done, with nothing checked. Grey:
 *  neither achieved nor not achieved. */
export const GOAL_OUTCOME_TONES: Readonly<Record<GoalOutcome, ChipStyle>> = {
  ...OBJECTIVE_OUTCOME_TONES,
  reported: { tone: 'neutral', label: { zh: '已汇报', en: 'Reported' } },
};

/** `platform_status.backup.status` (review 2026-10-02 D-28): the nightly backup's freshness, from
 *  the backup service's `last-success` marker — `unknown` when the kernel cannot read one. */
export const BACKUP_FRESHNESS_TONES: Readonly<Record<PlatformBackupStatusWire, ChipStyle>> = {
  fresh: { tone: 'ok', label: { zh: '正常', en: 'Up to date' } },
  stale: { tone: 'danger', label: { zh: '已过期', en: 'Stale' } },
  unknown: { tone: 'neutral', label: { zh: '未知', en: 'Unknown' } },
};

/** `platform_updates.feedFreshness.status` (S10 U1): whether the `channel.json` the host's
 *  `update-feed` service downloads is recent and valid. `stale` is only a warning (the old file is
 *  still used), `invalid` means the kernel rejected the file; `missing` is the quiet "never fetched
 *  yet" state. */
export const UPDATE_FEED_TONES: Readonly<Record<PlatformUpdateFeedStatusWire, ChipStyle>> = {
  fresh: { tone: 'ok', label: { zh: '正常', en: 'Up to date' } },
  stale: { tone: 'warn', label: { zh: '已陈旧', en: 'Stale' } },
  invalid: { tone: 'danger', label: { zh: '异常', en: 'Invalid' } },
  missing: { tone: 'neutral', label: { zh: '尚未取到', en: 'Not fetched yet' } },
};

/** S11 P1-B: an install record (`ChangeSegmentWire.status`, the 能力目录 安装记录 tab). Verification
 *  is recorded from P1-C on; until then a record stays 已应用 or becomes 已撤销. */
export const CHANGE_SEGMENT_TONES: Readonly<Record<ChangeSegmentStatus, ChipStyle>> = {
  applied: { tone: 'ok', label: { zh: '已应用', en: 'Applied' } },
  verified: { tone: 'ok', label: { zh: '已核验', en: 'Verified' } },
  verification_failed: { tone: 'danger', label: { zh: '核验未通过', en: 'Verification failed' } },
  rolled_back: { tone: 'neutral', label: { zh: '已撤销', en: 'Rolled back' } },
};

/** S11 AA4a: an admin proposal's segment addressed to this workspace
 *  (`ReceivedAdminProposalSegmentWire.status`, the 能力目录 管理员提案 tab): 待确认 until this
 *  workspace's owner applies or rejects it, or the administrator who proposed it withdraws it;
 *  已撤销 once the install record its apply left is rolled back. */
export const ADMIN_PROPOSAL_SEGMENT_TONES: Readonly<Record<AdminProposalSegmentStatus, ChipStyle>> =
  {
    proposed: { tone: 'warn', label: { zh: '待确认', en: 'Awaiting decision' } },
    applied: { tone: 'ok', label: { zh: '已应用', en: 'Applied' } },
    rejected: { tone: 'danger', label: { zh: '已拒绝', en: 'Rejected' } },
    withdrawn: { tone: 'neutral', label: { zh: '已撤回', en: 'Withdrawn' } },
    rolled_back: { tone: 'neutral', label: { zh: '已撤销', en: 'Rolled back' } },
  };

/** S11 AA4b: a whole admin proposal, as the platform lists it (`adminProposalStatusOf`). */
export const ADMIN_PROPOSAL_TONES: Readonly<Record<AdminProposalStatus, ChipStyle>> = {
  proposed: { tone: 'warn', label: { zh: '待确认', en: 'Awaiting decisions' } },
  partially_applied: { tone: 'info', label: { zh: '部分已应用', en: 'Partly applied' } },
  applied: { tone: 'ok', label: { zh: '已应用', en: 'Applied' } },
  closed: { tone: 'neutral', label: { zh: '已结束', en: 'Closed' } },
};

/** S11 AA4b: a platform change segment (平台变更记录) — what a platform segment's apply recorded. */
export const PLATFORM_CHANGE_SEGMENT_TONES: Readonly<
  Record<PlatformChangeSegmentStatus, ChipStyle>
> = {
  applied: { tone: 'ok', label: { zh: '已应用', en: 'Applied' } },
  rolled_back: { tone: 'neutral', label: { zh: '已撤销', en: 'Rolled back' } },
};

/** S11 P1-B: what one change of an install record left is now (`ChangeItemWire.state`). */
export const CHANGE_ITEM_STATE_TONES: Readonly<Record<ChangeItemState, ChipStyle>> = {
  in_effect: { tone: 'ok', label: { zh: '生效中', en: 'In effect' } },
  replaced: { tone: 'warn', label: { zh: '已被后来的改动替换', en: 'Replaced since' } },
  not_installed: { tone: 'neutral', label: { zh: '已不在工作区', en: 'No longer installed' } },
};

/** S11 P1-C: what a workspace has of a capability pack (`PackWire.status`, the 能力目录 能力包
 *  tab), for the pack and for each of its components. */
export const PACK_INSTALL_TONES: Readonly<Record<PackInstallStatus, ChipStyle>> = {
  not_installed: { tone: 'neutral', label: { zh: '未安装', en: 'Not installed' } },
  up_to_date: { tone: 'ok', label: { zh: '已是最新', en: 'Up to date' } },
  outdated: { tone: 'info', label: { zh: '有新版', en: 'Update available' } },
  customized: { tone: 'warn', label: { zh: '已定制', en: 'Customized' } },
};

/** Legacy 1065 (UX P3 on #1749): `awaiting_requester` is derived — a `verifying` run that waits
 *  for its requester's word alone (`GoalRunWire.awaitingConfirmation`, the kernel's rule), and the
 *  pending `requester_confirm` check of such a run. Said as a wait on them, not as the platform
 *  still checking; the same label for both, so the chip atop the page and the check under
 *  Acceptance agree. */
const AWAITING_REQUESTER: ChipStyle = {
  tone: 'warn',
  label: { zh: '等请求人确认', en: 'Waiting for the requester' },
  live: true,
};

export type GoalRunDisplayStatus = GoalRunStatus | 'awaiting_requester';
export const GOAL_RUN_DISPLAY_VALUES: readonly GoalRunDisplayStatus[] = [
  ...GOAL_RUN_STATUS_VALUES,
  'awaiting_requester',
];

/** A reader without the field (a scheduled task's runs, a chat card) keeps the wire state. */
export function deriveGoalRunStatus(goal: {
  readonly status: GoalRunStatus;
  readonly awaitingConfirmation?: boolean;
}): GoalRunDisplayStatus {
  return goal.status === 'verifying' && goal.awaitingConfirmation === true
    ? 'awaiting_requester'
    : goal.status;
}

export type GoalCheckDisplayStatus = GoalAcceptanceCheckStatus | 'awaiting_requester';
export const GOAL_CHECK_DISPLAY_VALUES: readonly GoalCheckDisplayStatus[] = [
  ...GOAL_ACCEPTANCE_CHECK_STATUS_VALUES,
  'awaiting_requester',
];

/** `runAwaitsRequester`: the run's `awaitingConfirmation`, given only for its latest round. */
export function deriveGoalCheckStatus(
  check: { readonly kind: GoalAcceptanceCheckKind; readonly status: GoalAcceptanceCheckStatus },
  runAwaitsRequester: boolean,
): GoalCheckDisplayStatus {
  return runAwaitsRequester && check.kind === 'requester_confirm' && check.status === 'pending'
    ? 'awaiting_requester'
    : check.status;
}

/** S11 GO6: a goal's execution status (`GoalRunWire.status`) — how far it ran, never whether it
 *  was achieved (that is its `outcome`, the `objectiveOutcome` machine). */
export const GOAL_RUN_TONES: Readonly<Record<GoalRunDisplayStatus, ChipStyle>> = {
  proposed: { tone: 'warn', label: { zh: '待确认', en: 'Awaiting confirmation' }, live: true },
  running: { tone: 'info', label: { zh: '进行中', en: 'Running' }, live: true },
  paused: { tone: 'warn', label: { zh: '已暂停', en: 'Paused' } },
  verifying: { tone: 'info', label: { zh: '验收中', en: 'Verifying' }, live: true },
  completed: { tone: 'ok', label: { zh: '已结束', en: 'Completed' } },
  cancelling: { tone: 'warn', label: { zh: '取消中', en: 'Cancelling' }, live: true },
  cancelled: { tone: 'neutral', label: { zh: '已取消', en: 'Cancelled' } },
  failed: { tone: 'danger', label: { zh: '已失败', en: 'Failed' } },
  awaiting_requester: AWAITING_REQUESTER,
};

/** S11 TR2b: a scheduled task (`TriggerWire.status`). Why it is paused, and whether an owner holds
 *  it, is said beside the chip (`lib/triggers.ts`). */
export const TRIGGER_TONES: Readonly<Record<TriggerStatus, ChipStyle>> = {
  proposed: { tone: 'warn', label: { zh: '待确认', en: 'Awaiting confirmation' } },
  active: { tone: 'ok', label: { zh: '生效中', en: 'Active' } },
  paused: { tone: 'warn', label: { zh: '已暂停', en: 'Paused' } },
  ended: { tone: 'neutral', label: { zh: '已结束', en: 'Ended' } },
  deleted: { tone: 'neutral', label: { zh: '已删除', en: 'Deleted' } },
  discarded: { tone: 'neutral', label: { zh: '未采用', en: 'Discarded' } },
};

/** S11 TR2b: what one time a scheduled task came due did (`TriggerRunWire.outcome`). */
export const TRIGGER_RUN_TONES: Readonly<Record<TriggerRunOutcome, ChipStyle>> = {
  started: { tone: 'ok', label: { zh: '已发起', en: 'Started' } },
  skipped: { tone: 'warn', label: { zh: '已跳过', en: 'Skipped' } },
  failed: { tone: 'danger', label: { zh: '没能发起', en: 'Could not start' } },
};

/** S11 TR2b: one revision of a scheduled task (`TriggerRevisionWire.status`). */
export const TRIGGER_REVISION_TONES: Readonly<Record<TriggerRevisionStatus, ChipStyle>> = {
  proposed: { tone: 'warn', label: { zh: '待确认', en: 'Awaiting confirmation' } },
  confirmed: { tone: 'ok', label: { zh: '已确认', en: 'Confirmed' } },
  rejected: { tone: 'neutral', label: { zh: '已拒绝', en: 'Rejected' } },
  expired: { tone: 'neutral', label: { zh: '已过期', en: 'Expired' } },
};

/** S11 GO6: one step of a goal (`StepRunWire.status`). */
export const STEP_RUN_TONES: Readonly<Record<StepRunStatus, ChipStyle>> = {
  pending: { tone: 'neutral', label: { zh: '等前置步骤', en: 'Waiting on earlier steps' } },
  ready: { tone: 'neutral', label: { zh: '可以开始', en: 'Ready' } },
  running: { tone: 'info', label: { zh: '运行中', en: 'Running' }, live: true },
  waiting: { tone: 'warn', label: { zh: '等待中', en: 'Waiting' }, live: true },
  succeeded: { tone: 'ok', label: { zh: '已完成', en: 'Succeeded' } },
  failed: { tone: 'danger', label: { zh: '已失败', en: 'Failed' } },
  superseded: { tone: 'neutral', label: { zh: '已被修订替换', en: 'Superseded' } },
  cancelled: { tone: 'neutral', label: { zh: '已取消', en: 'Cancelled' } },
  skipped: { tone: 'neutral', label: { zh: '已跳过', en: 'Skipped' } },
};

/** GO19a: a checkpoint of a goal (`StepApprovalWire.status`). It lets a plan go on and approves no
 *  action, so neither 「批准」 nor 「拒绝」 is said (UX seat on #1959). */
export const STEP_APPROVAL_TONES: Readonly<Record<StepApprovalStatus, ChipStyle>> = {
  pending: { tone: 'warn', label: { zh: '等人决定', en: 'Waiting for a decision' }, live: true },
  approved: { tone: 'ok', label: { zh: '已通过', en: 'Passed' } },
  rejected: { tone: 'danger', label: { zh: '没有通过', en: 'Did not pass' } },
  expired: { tone: 'neutral', label: { zh: '已过期', en: 'Expired' } },
  withdrawn: { tone: 'neutral', label: { zh: '已撤回', en: 'Withdrawn' } },
};

/** S11 GO6: one acceptance check of a goal or a step (`GoalAcceptanceCheckWire.status`). */
export const GOAL_CHECK_TONES: Readonly<Record<GoalCheckDisplayStatus, ChipStyle>> = {
  pending: { tone: 'warn', label: { zh: '验收中', en: 'Pending' }, live: true },
  passed: { tone: 'ok', label: { zh: '通过', en: 'Passed' } },
  failed: { tone: 'danger', label: { zh: '未通过', en: 'Failed' } },
  unavailable: { tone: 'warn', label: { zh: '无法验收', en: 'Could not check' } },
  superseded: { tone: 'neutral', label: { zh: '已作废', en: 'Superseded' } },
  awaiting_requester: AWAITING_REQUESTER,
};

/** S11 GO6: a revision of a goal's plan (`PlanRevisionWire.status`). Which accepted revision is in
 *  force is the goal's `currentRevision`, not a status — the page says that beside the chip. */
export const PLAN_REVISION_TONES: Readonly<Record<PlanRevisionStatus, ChipStyle>> = {
  proposed: { tone: 'warn', label: { zh: '待确认', en: 'Proposed' } },
  accepted: { tone: 'ok', label: { zh: '已采纳', en: 'Accepted' } },
  rejected: { tone: 'danger', label: { zh: '已拒绝', en: 'Rejected' } },
};

/** S11 GO9a: one round of a goal's planner (`GoalDetailWire.planningRounds`). */
export const PLANNING_ROUND_TONES: Readonly<Record<PlanningRoundStatus, ChipStyle>> = {
  running: { tone: 'info', label: { zh: '规划中', en: 'Planning' } },
  proposed: { tone: 'accent', label: { zh: '已提修订', en: 'Proposed a revision' } },
  applied: { tone: 'ok', label: { zh: '已按授权采用', en: 'Adopted on the requester’s leave' } },
  no_revision: { tone: 'neutral', label: { zh: '无可行修订', en: 'No revision' } },
  failed: { tone: 'warn', label: { zh: '没有结果', en: 'No result' } },
  abandoned: { tone: 'neutral', label: { zh: '已作废', en: 'Dropped' } },
};

/** S11 P1-E: where a system a pack needs stands in the workspace (`PackRequirementWire.state`,
 *  the 能力包 detail and install review, and an install record's verification). */
export const PACK_REQUIREMENT_TONES: Readonly<Record<PackRequirementState, ChipStyle>> = {
  connected: { tone: 'ok', label: { zh: '已接入', en: 'Connected' } },
  can_enable: { tone: 'warn', label: { zh: '待启用', en: 'Can be enabled' } },
  needs_platform: { tone: 'danger', label: { zh: '平台未提供', en: 'Not offered' } },
};

/** S10 E3-2a: how an evaluation trial came out — `queued` (E3-2b: a draft evaluation's trial
 *  waiting its turn), `running`, its verdict once `scored`, `errored`, or `voided` (E3-2b: its
 *  evaluation was cancelled before it started, `trialVoided`) — `EvalTrialWire`'s `status`,
 *  `verdict` and `error` read together, `lib/eval-runs.ts` `trialOutcomeStatus`. */
export const EVAL_TRIAL_OUTCOME_VALUES = [
  'queued',
  'running',
  'passed',
  'failed',
  'errored',
  'voided',
] as const;
export type EvalTrialOutcome = (typeof EVAL_TRIAL_OUTCOME_VALUES)[number];
export const EVAL_TRIAL_TONES: Readonly<Record<EvalTrialOutcome, ChipStyle>> = {
  queued: { tone: 'neutral', label: { zh: '排队中', en: 'Queued' }, live: true },
  running: { tone: 'info', label: { zh: '运行中', en: 'Running' }, live: true },
  passed: { tone: 'ok', label: { zh: '通过', en: 'Passed' } },
  failed: { tone: 'danger', label: { zh: '未通过', en: 'Failed' } },
  errored: { tone: 'warn', label: { zh: '出错', en: 'Errored' } },
  voided: { tone: 'neutral', label: { zh: '已作废', en: 'Voided' } },
};

/** S10 E3-2a: one assertion of a case, as a trial judged it (`EvalAssertionResultWire.outcome`). */
export const EVAL_ASSERTION_OUTCOME_VALUES = ['satisfied', 'unsatisfied', 'undetermined'] as const;
export const EVAL_ASSERTION_TONES: Readonly<
  Record<(typeof EVAL_ASSERTION_OUTCOME_VALUES)[number], ChipStyle>
> = {
  satisfied: { tone: 'ok', label: { zh: '成立', en: 'Holds' } },
  unsatisfied: { tone: 'danger', label: { zh: '不成立', en: 'Does not hold' } },
  undetermined: { tone: 'warn', label: { zh: '无法判断', en: 'Undetermined' } },
};

/** S10 E3-2b: where a draft evaluation stands — `running`, `cancelled`, or once it finished its
 *  verdict (`DraftEvaluationSummaryWire`'s `status` and `verdict` read together,
 *  `lib/draft-evaluations.ts` `draftEvaluationOutcome`). */
export const DRAFT_EVALUATION_OUTCOME_VALUES = [
  'running',
  'cancelled',
  ...DRAFT_EVALUATION_VERDICT_VALUES,
] as const;
export type DraftEvaluationOutcome = 'running' | 'cancelled' | DraftEvaluationVerdict;
export const DRAFT_EVALUATION_TONES: Readonly<Record<DraftEvaluationOutcome, ChipStyle>> = {
  running: { tone: 'info', label: { zh: '评测中', en: 'Evaluating' }, live: true },
  cancelled: { tone: 'neutral', label: { zh: '已取消', en: 'Cancelled' } },
  better: { tone: 'ok', label: { zh: '优于基线', en: 'Better' } },
  non_inferior: { tone: 'ok', label: { zh: '不差于基线', en: 'Non-inferior' } },
  inconclusive: { tone: 'warn', label: { zh: '没有定论', en: 'Inconclusive' } },
  unmeasured: { tone: 'warn', label: { zh: '无法比较', en: 'Unmeasured' } },
  regressed: { tone: 'danger', label: { zh: '有回归', en: 'Regressed' } },
  refuted: { tone: 'danger', label: { zh: '机制未证实', en: 'Refuted' } },
  worse: { tone: 'danger', label: { zh: '差于基线', en: 'Worse' } },
  contaminated: { tone: 'danger', label: { zh: '受污染', en: 'Contaminated' } },
};

/** S10 E3-2b: one stage of a draft evaluation (`DraftEvaluationStageWire.status`). Whether an
 *  ended stage passed is the evaluation's `decidedBy` — the stage card says that beside the chip. */
export const DRAFT_EVALUATION_STAGE_TONES: Readonly<Record<DraftEvaluationStageStatus, ChipStyle>> =
  {
    waiting: { tone: 'neutral', label: { zh: '等待中', en: 'Waiting' } },
    running: { tone: 'info', label: { zh: '运行中', en: 'Running' }, live: true },
    ended: { tone: 'neutral', label: { zh: '已跑完', en: 'Ended' } },
    skipped: { tone: 'neutral', label: { zh: '已跳过', en: 'Skipped' } },
    not_run: { tone: 'neutral', label: { zh: '未运行', en: 'Not run' } },
    cancelled: { tone: 'neutral', label: { zh: '已取消', en: 'Cancelled' } },
  };

/** S10 E3-3a (#842 UX P2-1): what became of the draft another version's unfavourable evaluation
 *  evaluated (`SkillPublishFamilyEntryWire.candidateState`) — its version still holds that content
 *  (draft, published, deprecated: `PUBLISHABLE_TONES`), or a reviewer rejected it, or its
 *  proposer discarded it or it expired. Neither is alarming in itself, so both stay neutral. */
export const SKILL_PUBLISH_CANDIDATE_TONES: Readonly<
  Record<SkillPublishCandidateState, ChipStyle>
> = {
  ...PUBLISHABLE_TONES,
  rejected: { tone: 'neutral', label: { zh: '已拒绝', en: 'Rejected' } },
  discarded: { tone: 'neutral', label: { zh: '已丢弃', en: 'Discarded' } },
};

/** Legacy 597 (S11 AA3a's `DRAFT_ORIGIN_VALUES`): who wrote a Skill / Procedure / WorkerDefinition /
 *  ontology version. An agent's — an entry, Worker or admin agent session, or an automation
 *  credential — is amber, "a person still has to read it"; a person's is grey; the platform's own
 *  template is blue (§5.9: system). */
export const DRAFT_ORIGIN_TONES: Readonly<Record<DraftOrigin, ChipStyle>> = {
  human: { tone: 'neutral', label: { zh: '人', en: 'A person' } },
  agent: { tone: 'warn', label: { zh: '智能体', en: 'An agent' } },
  platform: { tone: 'info', label: { zh: '平台模板', en: 'Platform template' } },
};

/** Legacy 597: an Operation version's `origin` (`OperationSummaryWire.origin`) — the gate's own
 *  manifest is blue (system); a proposal is coloured as `DRAFT_ORIGIN_TONES`. */
export const OPERATION_ORIGIN_VALUES = OperationSummaryWireSchema.shape.origin.unwrap().options;
export type OperationOrigin = (typeof OPERATION_ORIGIN_VALUES)[number];
export const OPERATION_ORIGIN_TONES: Readonly<Record<OperationOrigin, ChipStyle>> = {
  import: { tone: 'info', label: { zh: '门的清单', en: 'Gate manifest' } },
  human: DRAFT_ORIGIN_TONES.human,
  agent: DRAFT_ORIGIN_TONES.agent,
};

const MACHINES: Readonly<
  Record<StatusMachine, { values: readonly string[]; tones: Readonly<Record<string, ChipStyle>> }>
> = {
  actionRequest: { values: ACTION_REQUEST_STATUS_VALUES, tones: ACTION_REQUEST_TONES },
  task: { values: TASK_STATUS_VALUES, tones: TASK_TONES },
  workerRun: { values: WORKER_RUN_STATUS_VALUES, tones: WORKER_RUN_TONES },
  connectionRequest: { values: CONNECTION_REQUEST_STATUS_VALUES, tones: CONNECTION_REQUEST_TONES },
  publishable: { values: PUBLISHABLE_STATUS_VALUES, tones: PUBLISHABLE_TONES },
  grant: { values: GRANT_STATUS_VALUES, tones: GRANT_TONES },
  role: { values: ROLE_VALUES, tones: ROLE_TONES },
  operationMode: { values: OPERATION_MODE_VALUES, tones: OPERATION_MODE_TONES },
  blastRadius: { values: BLAST_RADIUS_VALUES, tones: BLAST_RADIUS_TONES },
  autoApprovable: { values: AUTO_APPROVABLE_VALUES, tones: AUTO_APPROVABLE_TONES },
  userStatus: { values: USER_STATUS_VALUES, tones: USER_STATUS_TONES },
  workspaceStatus: { values: WorkspaceStatusWireSchema.options, tones: WORKSPACE_STATUS_TONES },
  workspacePurpose: { values: WorkspacePurposeWireSchema.options, tones: WORKSPACE_PURPOSE_TONES },
  gateInstance: { values: GATE_INSTANCE_STATUS_VALUES, tones: GATE_INSTANCE_TONES },
  gateHealth: { values: GateHealthWireSchema.options, tones: GATE_HEALTH_TONES },
  gateTrust: { values: GateTrustWireSchema.options, tones: GATE_TRUST_TONES },
  connectorMode: { values: ConnectorModeWireSchema.options, tones: CONNECTOR_MODE_TONES },
  serviceHealth: {
    values: ServiceHealthWireSchema.shape.status.options,
    tones: SERVICE_HEALTH_TONES,
  },
  platformRole: { values: PlatformRoleWireSchema.options, tones: PLATFORM_ROLE_TONES },
  piDrift: { values: PiDriftStatusWireSchema.options, tones: PI_DRIFT_TONES },
  backupFreshness: {
    values: PlatformBackupStatusWireSchema.options,
    tones: BACKUP_FRESHNESS_TONES,
  },
  updateFeed: {
    values: PlatformUpdateFeedStatusWireSchema.options,
    tones: UPDATE_FEED_TONES,
  },
  objectiveOutcome: { values: OBJECTIVE_OUTCOME_VALUES, tones: OBJECTIVE_OUTCOME_TONES },
  goalOutcome: { values: GOAL_OUTCOME_VALUES, tones: GOAL_OUTCOME_TONES },
  selfConnection: { values: SELF_CONNECTION_STATUS_VALUES, tones: SELF_CONNECTION_TONES },
  changeSegment: { values: CHANGE_SEGMENT_STATUS_VALUES, tones: CHANGE_SEGMENT_TONES },
  adminProposalSegment: {
    values: ADMIN_PROPOSAL_SEGMENT_STATUS_VALUES,
    tones: ADMIN_PROPOSAL_SEGMENT_TONES,
  },
  adminProposal: { values: ADMIN_PROPOSAL_STATUS_VALUES, tones: ADMIN_PROPOSAL_TONES },
  platformChangeSegment: {
    values: PLATFORM_CHANGE_SEGMENT_STATUS_VALUES,
    tones: PLATFORM_CHANGE_SEGMENT_TONES,
  },
  changeItemState: { values: CHANGE_ITEM_STATE_VALUES, tones: CHANGE_ITEM_STATE_TONES },
  packInstall: { values: PACK_INSTALL_STATUS_VALUES, tones: PACK_INSTALL_TONES },
  goalRun: { values: GOAL_RUN_DISPLAY_VALUES, tones: GOAL_RUN_TONES },
  stepRun: { values: STEP_RUN_STATUS_VALUES, tones: STEP_RUN_TONES },
  stepApproval: { values: STEP_APPROVAL_STATUS_VALUES, tones: STEP_APPROVAL_TONES },
  goalCheck: { values: GOAL_CHECK_DISPLAY_VALUES, tones: GOAL_CHECK_TONES },
  planRevision: { values: PLAN_REVISION_STATUS_VALUES, tones: PLAN_REVISION_TONES },
  planningRound: { values: PLANNING_ROUND_STATUS_VALUES, tones: PLANNING_ROUND_TONES },
  packRequirement: { values: PACK_REQUIREMENT_STATE_VALUES, tones: PACK_REQUIREMENT_TONES },
  evalTrial: { values: EVAL_TRIAL_OUTCOME_VALUES, tones: EVAL_TRIAL_TONES },
  evalAssertion: { values: EVAL_ASSERTION_OUTCOME_VALUES, tones: EVAL_ASSERTION_TONES },
  draftEvaluation: { values: DRAFT_EVALUATION_OUTCOME_VALUES, tones: DRAFT_EVALUATION_TONES },
  draftEvaluationStage: {
    values: DRAFT_EVALUATION_STAGE_STATUS_VALUES,
    tones: DRAFT_EVALUATION_STAGE_TONES,
  },
  skillPublishCandidate: {
    values: SKILL_PUBLISH_CANDIDATE_STATE_VALUES,
    tones: SKILL_PUBLISH_CANDIDATE_TONES,
  },
  draftOrigin: { values: DRAFT_ORIGIN_VALUES, tones: DRAFT_ORIGIN_TONES },
  operationOrigin: { values: OPERATION_ORIGIN_VALUES, tones: OPERATION_ORIGIN_TONES },
  trigger: { values: TRIGGER_STATUS_VALUES, tones: TRIGGER_TONES },
  triggerRun: { values: TRIGGER_RUN_OUTCOME_VALUES, tones: TRIGGER_RUN_TONES },
  triggerRevision: { values: TRIGGER_REVISION_STATUS_VALUES, tones: TRIGGER_REVISION_TONES },
};

export interface ResolvedChipStyle extends ChipStyle {
  /** `true` when `status` is not a value of that machine's enum — rendered as a dashed neutral
   *  chip with the raw value, never silently restyled as something it is not. */
  readonly unknown: boolean;
}

export function statusChipStyle(machine: StatusMachine, status: string): ResolvedChipStyle {
  const entry = MACHINES[machine];
  const style = entry.values.includes(status) ? entry.tones[status] : undefined;
  if (!style) return { tone: 'neutral', label: status, unknown: true };
  return { ...style, unknown: false };
}

/** The enum values of one machine, for filter tabs — always the shared array, never retyped. */
export function statusValues(machine: StatusMachine): readonly string[] {
  return MACHINES[machine].values;
}
