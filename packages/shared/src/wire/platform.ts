import { z } from 'zod';
import { OPERATION_BINDING_KEYS } from '../action-description.js';
import { ATTACHMENT_RETENTION_MAX_DAYS, AttachmentLimitsSchema } from '../attachment.js';
import {
  AuditActingThroughSchema,
  BlastRadiusSchema,
  GateCredentialModeSchema,
  OperationModeSchema,
  PublishableStatusSchema,
  RoleSchema,
} from '../enums.js';
import { GoalBudgetSchema } from '../goal-plan.js';
import { ProviderHealthWireSchema } from '../provider-health.js';
import {
  MigrationRefSchema,
  PiReleaseVersionSchema,
  PiSdkSuiteResultSchema,
  PlatformReleaseVersionSchema,
  ReleaseChannelReleaseSchema,
  ReleaseChannelUrlSchema,
} from '../release-channel.js';
import { TRIGGER_ACTIVE_LIMIT_CEILING, TRIGGER_MIN_INTERVAL_FLOOR_MINUTES } from '../trigger.js';
import { ChangeProvenanceWireSchema } from './change-plan.js';
import { GateChangeScopeWireSchema } from './gate-change-scope.js';
import { CONNECTOR_NAME_PATTERN } from './gate-instance-fields.js';
import { GateLogScopeWireSchema } from './gate-log-scope.js';

/**
 * wire/platform: the platform-management plane's wire shapes (docs/platform-admin-design.md §5,
 * P-A1). Every capability that returns one of these is `scope: 'platform'` — callable only by a
 * console session whose user is `platform_role = 'admin'`, never by a workspace Principal or a
 * Handle (design doc §7.11 "`scope:'platform'`"). Mirrors `application/gateway/platform-handlers.ts`.
 */

export const PlatformRoleWireSchema = z.enum(['admin', 'user']);
export type PlatformRoleWire = z.infer<typeof PlatformRoleWireSchema>;

export const UserStatusWireSchema = z.enum(['active', 'disabled']);
export type UserStatusWire = z.infer<typeof UserStatusWireSchema>;

/** S5.3 (`workspaces.purpose`, migration core 0028): why the workspace exists. `ephemeral` — an
 *  acceptance run or a demo — carries `expiresAt` and is retired by
 *  `scripts/delete-workspaces-matching.sh --expired`; `standard` never expires. S11 AA3a
 *  (migration core 0050): `admin_trial` — a trial workspace, the only kind of workspace a platform
 *  administrator's admin agent may act in (plan I-A6); an ordinary workspace with no privileges,
 *  never the platform default, and a workspace never becomes one or stops being one. Set at
 *  creation (`create_workspace`'s `purpose`, `create-workspace --purpose`), read-only on the
 *  console. */
export const WorkspacePurposeWireSchema = z.enum(['standard', 'ephemeral', 'admin_trial']);
export type WorkspacePurposeWire = z.infer<typeof WorkspacePurposeWireSchema>;

/** One membership as the users page shows it (the "workspace@role" chip). */
export const UserMembershipWireSchema = z
  .object({
    workspaceId: z.string(),
    workspaceName: z.string(),
    workspaceStatus: z.enum(['active', 'disabled']),
    /** The workspace's `purpose` (legacy 596): the console marks a membership of an `admin_trial`
     *  workspace 「试验」 wherever it lists one — the switcher, the sidebar, the users page. */
    workspacePurpose: WorkspacePurposeWireSchema,
    principalId: z.string(),
    role: RoleSchema,
    /** `true` when the membership Principal is disabled (S3.11 `disable_principal`). */
    disabled: z.boolean(),
  })
  .strict();
export type UserMembershipWire = z.infer<typeof UserMembershipWireSchema>;

/**
 * A platform user as the directory lists it. `hasPassword: false` is the "待激活" state — a user
 * backfilled from a pre-S4.1 Principal (migration 0019) or created without a password; the
 * admin resets a temporary password or merges it into a real account.
 */
export const UserWireSchema = z
  .object({
    id: z.string(),
    login: z.string(),
    displayName: z.string(),
    platformRole: PlatformRoleWireSchema,
    status: UserStatusWireSchema,
    hasPassword: z.boolean(),
    mustChangePassword: z.boolean(),
    /** `null` = inherit the platform default (`PlatformSettings.defaultDailyCallLimit`). */
    dailyCallLimit: z.number().int().nonnegative().nullable(),
    /** `null` = inherit the platform default (`PlatformSettings.defaultMonthlyTokenBudget`). */
    monthlyTokenBudget: z.number().int().nonnegative().nullable(),
    /** Most recent console login (`user_sessions.created_at`), ISO string; `null` = never. */
    lastLoginAt: z.string().nullable(),
    createdAt: z.string(),
    memberships: z.array(UserMembershipWireSchema),
  })
  .strict();
export type UserWire = z.infer<typeof UserWireSchema>;

/** `create_user` / `reset_user_password`: the temporary password is returned exactly once and is
 *  never persisted or audited (`redactedParamKeys`). */
export const CreateUserResultWireSchema = z
  .object({
    user: UserWireSchema,
    temporaryPassword: z.string(),
  })
  .strict();
export type CreateUserResultWire = z.infer<typeof CreateUserResultWireSchema>;

export const ResetUserPasswordResultWireSchema = z
  .object({
    userId: z.string(),
    temporaryPassword: z.string(),
  })
  .strict();
export type ResetUserPasswordResultWire = z.infer<typeof ResetUserPasswordResultWireSchema>;

export const RemoveMembershipResultWireSchema = z
  .object({
    userId: z.string(),
    workspaceId: z.string(),
    removed: z.boolean(),
  })
  .strict();

/**
 * Platform settings (design §6.6 — the "soft policy" half; auth config, internal-plane tokens and
 * image allowlists stay in env on purpose). One row, versioned; `envAdmins` is read-only here —
 * it mirrors `NEXTTIME_PLATFORM_ADMINS` so the users page can explain why those accounts cannot be
 * disabled or demoted.
 */
export const PlatformSettingsWireSchema = z
  .object({
    siteName: z.string(),
    /** Markdown, shown in the console top bar; empty = none. */
    announcement: z.string(),
    /** Appended to every entry / Worker system prompt (P-A2 wires it in; stored from P-A1). */
    instanceInstructions: z.string(),
    /** The workspace every page-created user joins as `member` unless the admin picks another. */
    defaultWorkspaceId: z.string().nullable(),
    /** `<provider>/<id>` new workspaces / AgentProfiles take; `null` = pi's own default. Set only
     *  via `set_platform_default_model` (validated against `list_platform_models`, S7-E E5) —
     *  never through `update_platform_settings`'s generic patch, the same treatment E1 gives
     *  `activeRuntimeImage` below. */
    defaultEntryModel: z.string().nullable(),
    defaultDailyCallLimit: z.number().int().nonnegative().nullable(),
    defaultMonthlyTokenBudget: z.number().int().nonnegative().nullable(),
    defaultPlatformRole: PlatformRoleWireSchema,
    passwordMinLength: z.number().int().min(8).max(128),
    /** S7-E (P-C §6.5 决定 E1): the runtime image `task/spawn` and the entry `startTurn` command
     *  request — a tag or digest reference the supervisor's image allowlist must also cover.
     *  `null` = worker-supervisor's own `WORKER_IMAGE` env default applies (unchanged pre-S7-E
     *  behavior). Set only via `set_active_runtime_image` (validated against `list_runtime_images`)
     *  or `rollback_runtime_image` — never through the generic `update_platform_settings` patch. */
    activeRuntimeImage: z.string().nullable(),
    /** P-B2b (`set_default_modules`, design §6.4 "默认模块"): module family names
     *  `create_workspace` installs into every new workspace, in this order. Names not currently in
     *  `list_modules`' own index are rejected by `set_default_modules`, never silently kept. */
    defaultModules: z.array(z.string().min(1)),
    /** C-006 (TR2; docs/console-backend-followup-design-2026-12-03.md §5.8 "平台开关"): scheduled
     *  tasks on or off for the whole platform — off unless an administrator turns them on. While
     *  off, no Trigger is made active (409 `triggers_disabled`) and none fires. */
    triggersEnabled: z.boolean(),
    /** The shortest interval allowed between two times of a Trigger's schedule, in minutes (15
     *  unless configured): a schedule that fires more often is refused. */
    triggerMinIntervalMinutes: z.number().int().min(TRIGGER_MIN_INTERVAL_FLOOR_MINUTES).max(1440),
    /** How many active Triggers one person may have at once (5 unless configured); a paused one
     *  does not count until it is resumed. */
    triggerActiveLimitPerPerson: z.number().int().min(1).max(TRIGGER_ACTIVE_LIMIT_CEILING),
    /** A `prompt` Trigger's budget for each run (TR3b): what one gets when it names none, and the
     *  most it may name, field by field (`TRIGGER_PROMPT_BUDGET_DEFAULT` unless configured). */
    triggerPromptBudget: GoalBudgetSchema,
    /** C-005 (AT0; docs/console-backend-followup-design-2026-12-03.md §4.12 "平台开关"): chat
     *  attachments on or off for the whole platform — off unless an administrator turns them on.
     *  While off, `get_attachment_limits` reports every category `turned_off` and an upload is
     *  refused (415 `unsupported_type`); attachments already stored stay readable, sendable and
     *  removable. */
    attachmentsEnabled: z.boolean(),
    /** C-005 (AT3; design D1): images on or off, apart from the other attachments — off unless an
     *  administrator turns them on, and off whatever it says while `attachmentsEnabled` is. An
     *  image has no text the platform can screen until text is recognized in it (AT5), so it has
     *  a switch of its own. While off, `get_attachment_limits` reports `image` `turned_off` and an
     *  image upload is refused (415 `unsupported_type`); images already stored stay readable,
     *  sendable and removable. */
    attachmentImagesEnabled: z.boolean(),
    /** C-005 (AT4a; docs/attachment-parser-design-2026-12-11.md §9, D-P5): documents, tables and
     *  PDFs on or off together, apart from the other attachments — off unless an administrator
     *  turns them on, and off whatever it says while `attachmentsEnabled` is. They are read by a
     *  parser of their own (a service with no network), so an operator can stop them alone when
     *  a flaw in a format is announced, without touching the host. While off,
     *  `get_attachment_limits` reports the three `turned_off`, an upload of one is refused (415
     *  `unsupported_type`), and one already taken but not yet read is not handed to the parser:
     *  half an hour after its upload it fails (`parse_failed`, `unavailable`) and its uploader
     *  may upload it again; ones already read stay readable, sendable and removable. While on with no parser configured, the three
     *  are `not_supported_yet` (AT4c, docs/attachment-parser-design-2026-12-11.md §7.1). */
    attachmentDocumentsEnabled: z.boolean(),
    /** C-005 (AT0; docs/console-backend-followup-design-2026-12-03.md §4.6): what each upload and
     *  each message is held to (`ATTACHMENT_LIMITS_DEFAULT` unless configured) — clients read them
     *  through `get_attachment_limits` and never hard-code them. */
    attachmentLimits: AttachmentLimitsSchema,
    /** How long a ready attachment outlives the archiving of its Chat before it expires and its
     *  content is deleted, in days (30 unless configured). */
    attachmentRetentionDaysAfterArchive: z.number().int().min(1).max(ATTACHMENT_RETENTION_MAX_DAYS),
    envAdmins: z.array(z.string()),
    version: z.number().int().nonnegative(),
    updatedAt: z.string().nullable(),
  })
  .strict();
export type PlatformSettingsWire = z.infer<typeof PlatformSettingsWireSchema>;

export const PlatformAuditRecordWireSchema = z
  .object({
    id: z.string(),
    action: z.string(),
    /** null for a platform row the operator CLI wrote with no resolvable administrator (遗留 54:
     *  `purge-workspace` / `purge-expired-workspaces` with neither `--actor` nor
     *  `NEXTTIME_PLATFORM_ADMINS` naming a real user), and for an account's lock, which is the
     *  platform's own act (`user.login_locked`, legacy 1248, `actingThrough: 'system'`) —
     *  `payload.attributedActor` is `false` on those rows. Every capability-dispatched platform row
     *  still always has one (`actingUser(context)`). */
    actorUserId: z.string().nullable(),
    actorLogin: z.string().nullable(),
    resourceType: z.string().nullable(),
    resourceId: z.string().nullable(),
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.string(),
    /** Batch D3 (kernel migration core 0054): what the act came through (`AUDIT_ACTING_THROUGH_VALUES`
     *  says what each value means), and the session of the Handle it came through — `null` on a
     *  row from before the column existed or written outside every capability call and background
     *  loop. */
    actingThrough: AuditActingThroughSchema.nullable(),
    actingSessionId: z.string().nullable(),
  })
  .strict();
export type PlatformAuditRecordWire = z.infer<typeof PlatformAuditRecordWireSchema>;

export const ServiceHealthWireSchema = z
  .object({
    service: z.string(),
    status: z.enum(['ok', 'degraded', 'down', 'unknown']),
    detail: z.string().optional(),
  })
  .strict();
export type ServiceHealthWire = z.infer<typeof ServiceHealthWireSchema>;

/** The first-run checklist (design §4): each item is the state of one page, read live, never a
 *  wizard step. `key` is stable for the web to map onto a page link. */
export const ChecklistItemWireSchema = z
  .object({
    key: z.enum(['providers', 'defaultWorkspace', 'integrations', 'users', 'runtime']),
    done: z.boolean(),
    detail: z.string(),
  })
  .strict();

export const PlatformOverviewWireSchema = z
  .object({
    version: z
      .object({
        kernel: z.string(),
        migrationsApplied: z.number().int().nonnegative(),
        latestMigration: z.string().nullable(),
      })
      .strict(),
    counts: z
      .object({
        users: z.number().int().nonnegative(),
        activeUsers: z.number().int().nonnegative(),
        pendingActivationUsers: z.number().int().nonnegative(),
        workspaces: z.number().int().nonnegative(),
        activeWorkspaces: z.number().int().nonnegative(),
        gatekeepers: z.number().int().nonnegative(),
        /** Models whose provider's last applicable test passed (`provider-health.ts` `ok`) — what
         *  can be picked with confidence (console audit P0-2). Only a successful test counts: with
         *  no readable health file (`providerHealthFile` not `ok`) this is 0 (review M1). */
        modelsAvailable: z.number().int().nonnegative(),
        /** Every model in `models.json`, whatever its provider's health. */
        modelsConfigured: z.number().int().nonnegative(),
        /** S8 W4-C (ui-audit O1/L1, convergence-plan-2026-09-25.md §6 W4): a cross-workspace
         *  `action_requests` count (`status = 'pending_approval'`), scoped to the same
         *  non-residue workspace set `gatekeepers` already counts over (§ this schema's own
         *  `gatekeepers` field) — an accept-* residue workspace's stray approvals should not
         *  inflate what the control tower calls "needs a human". */
        pendingActionRequests: z.number().int().nonnegative(),
        /** S8 W4-C: a cross-workspace `tasks` count (`status = 'running'`), same non-residue
         *  workspace scope as `pendingActionRequests`. */
        runningTasks: z.number().int().nonnegative(),
      })
      .strict(),
    /** S8 W4-C (ui-audit O1/L1/G1; leftover 62/70): the same `ops.collector_silent` predicate
     *  `substrate/audit/invariant-checks.ts` already runs on a timer and `graph_freshness`
     *  (S8 W4-A) restates per-workspace, aggregated here across every non-residue workspace —
     *  `staleThresholdMs` is always `DEFAULT_COLLECTOR_SILENCE_THRESHOLD_MS` (2 hours), never a
     *  parameter, for the same reason `graph_freshness`'s own doc comment gives. */
    graphFreshness: z
      .object({
        staleThresholdMs: z.number().int().positive(),
        /** Sources (collectors, external runtimes) that have observed at least once but not
         *  within `staleThresholdMs` — never counts a Source with no observation at all (it never
         *  established a cadence to fall silent from). */
        staleSourceCount: z.number().int().nonnegative(),
        /** Distinct workspaces contributing at least one row to `staleSourceCount`. */
        affectedWorkspaceCount: z.number().int().nonnegative(),
      })
      .strict(),
    /** The services this read answers for itself: `kernel` and `postgres`. The ones a probe
     *  reaches (llm-proxy, worker-supervisor, egress-proxy, the attachment parser) are
     *  `platform_status`'s alone, so two pages never disagree about one service (legacy 909). */
    health: z.array(ServiceHealthWireSchema),
    /** Whether the kernel could read llm-proxy's `provider-health.json`: `missing` (never
     *  written — an older llm-proxy or an unwritable models directory) and `invalid` (a symlink,
     *  not a regular file, too large, malformed) both leave every provider's health unknown. */
    providerHealthFile: z.enum(['ok', 'missing', 'invalid']),
    /** Whether the kernel could read `models.json` itself: `unreadable` (missing, not JSON, or
     *  not the models.json shape) is a broken configuration file — distinct from a readable file
     *  with no provider in it (`modelsConfigured` 0), which is "no provider yet" (console audit,
     *  acceptance-537). */
    modelsCatalog: z.enum(['ok', 'unreadable']),
    /** Each model provider in `models.json` with its health (`null` = unknown: the file is not
     *  readable or does not name it) and how many models it serves — the overview's 「需要人处理」
     *  lists every one that is not `ok`. */
    modelProviders: z.array(
      z
        .object({
          id: z.string(),
          health: ProviderHealthWireSchema.nullable(),
          models: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    checklist: z.array(ChecklistItemWireSchema),
    /** The newest platform audit rows that changed something — reads (a registry capability with
     *  no side effects) are left out, among the latest 1000 rows (console audit P1-14). */
    recentAudit: z.array(PlatformAuditRecordWireSchema),
  })
  .strict();
export type PlatformOverviewWire = z.infer<typeof PlatformOverviewWireSchema>;

// -------------------------------------------------------------------------------------------
// P-A2 (docs/platform-admin-design.md §2 "工作区配置归管理面", §5 "工作区配置" row): the platform
// view of a workspace — the one shape `list_workspaces` / `create_workspace` / `update_workspace`
// / `set_workspace_status` / `set_allowed_models` all return.
// -------------------------------------------------------------------------------------------

export const WorkspaceStatusWireSchema = z.enum(['active', 'disabled']);
export type WorkspaceStatusWire = z.infer<typeof WorkspaceStatusWireSchema>;

/** One `owner` membership of a workspace as the workspace-configuration page shows it. */
export const WorkspaceOwnerWireSchema = z
  .object({
    userId: z.string(),
    login: z.string(),
    displayName: z.string(),
    principalId: z.string(),
  })
  .strict();
export type WorkspaceOwnerWire = z.infer<typeof WorkspaceOwnerWireSchema>;

/**
 * A workspace as the platform plane sees it (`get_workspace`'s `WorkspaceWire` is the member's
 * view of the one they are in; this is the administrator's view of any). `entryModel` is the model the workspace's entry
 * agents take when a user has not picked one in "我的智能体" (`AgentPolicy.defaultModel`, mirrored
 * in `workspaces.entry_model`); `allowedModels` is the list "我的智能体" narrows to (`[]` = every
 * model in the llm-proxy catalog). `isDefault` marks the platform default workspace
 * (`PlatformSettings.defaultWorkspaceId`) — it cannot be disabled.
 */
/** S5.1 (`workspaces.ontology_enforcement`, migration core 0025): what a Link write that the
 *  workspace's published ontology does not license does — `reject` (400 `ontology_violation`) or
 *  `warn` (written, audited, counted by invariant I-S5-1). New workspaces default to `reject`. */
export const OntologyEnforcementWireSchema = z.enum(['reject', 'warn']);
export type OntologyEnforcementWire = z.infer<typeof OntologyEnforcementWireSchema>;

export const PlatformWorkspaceWireSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: WorkspaceStatusWireSchema,
    entryModel: z.string().nullable(),
    allowedModels: z.array(z.string()),
    ontologyEnforcement: OntologyEnforcementWireSchema,
    purpose: WorkspacePurposeWireSchema,
    /** ISO timestamp; `null` unless `purpose` is `ephemeral`. */
    expiresAt: z.string().nullable(),
    /** S6 (migration core 0030): when `set_workspace_status` last disabled it; `null` while
     *  active — and `null` on a workspace disabled before 0030, which counts as "retention
     *  elapsed" (docs/console-completion-plan.md §12 决定 3). */
    disabledAt: z.string().nullable(),
    /** S6: `purge_workspace` would accept this workspace right now — disabled for 7 days (or
     *  disabled before 0030), or an ephemeral workspace past `expiresAt`; never the platform
     *  default workspace. The console shows the purge entry only when this is `true`. */
    purgeable: z.boolean(),
    isDefault: z.boolean(),
    /** Active human memberships (Principals with a user, not disabled). */
    memberCount: z.number().int().nonnegative(),
    owners: z.array(WorkspaceOwnerWireSchema),
    createdAt: z.string(),
  })
  .strict();
export type PlatformWorkspaceWire = z.infer<typeof PlatformWorkspaceWireSchema>;

// -------------------------------------------------------------------------------------------
// S6 A1 / A6 (docs/console-completion-plan.md §4 "Workspace 生命周期", §5.2, §6 rows
// `purge_workspace` / `purge_user`): the purge plane — `purged` is a workspace's terminal state
// (rows and cascade deleted, the platform audit row kept), and a never-activated user is
// deleted either with its workspace (edge (b)) or by `purge_user`.
// -------------------------------------------------------------------------------------------

/** Why `purge_workspace` accepts the workspace (the two preconditions of §5.2). */
export const PurgeWorkspaceReasonWireSchema = z.enum([
  'disabled_retention_elapsed',
  'ephemeral_expired',
]);
export type PurgeWorkspaceReasonWire = z.infer<typeof PurgeWorkspaceReasonWireSchema>;

/** §4 edge (a): a `service` Principal (a collector, an external runtime) still exists in the
 *  workspace — some process out there may hold its Handle and will start failing with 401 the
 *  moment the purge runs (leftover 41's origin). Shown in the confirmation before purging. */
export const PurgeWarningWireSchema = z
  .object({
    kind: z.literal('service_handle_in_use'),
    principalId: z.string(),
    /** The service Principal's display name (`issue-service-handle --name`). */
    name: z.string().nullable(),
    /** Its Handles not yet revoked or expired at assessment time. */
    activeHandles: z.number().int().nonnegative(),
  })
  .strict();
export type PurgeWarningWire = z.infer<typeof PurgeWarningWireSchema>;

export const PurgedUserWireSchema = z.object({ id: z.string(), login: z.string() }).strict();
export type PurgedUserWire = z.infer<typeof PurgedUserWireSchema>;

/**
 * `purge_workspace`'s result for both its modes — the preview (`confirm` omitted or `false`:
 * nothing deleted, every field is "what would happen") and the execution (`confirm: true`,
 * `executed: true`: every field is what happened). The console's two-step confirmation shows the
 * preview, then sends `confirm: true`.
 *
 * `counts` is keyed by the workspace-scoped table the rows come from, camel-cased
 * (`capabilityHandles`, `auditRecords`, `facts`, …), only tables that held at least one row;
 * `totalRows` is their sum. `principalIds` / `taskIds` are for the host-side cleanup the kernel
 * cannot do itself — each Principal's resident entry container and data directory, each Task's
 * `workspaces/tasks/<taskId>` directory (`scripts/delete-workspace.sh`).
 */
export const PurgeWorkspaceResultWireSchema = z
  .object({
    workspaceId: z.string(),
    name: z.string(),
    purpose: WorkspacePurposeWireSchema,
    status: WorkspaceStatusWireSchema,
    reason: PurgeWorkspaceReasonWireSchema,
    executed: z.boolean(),
    counts: z.record(z.string(), z.number().int().nonnegative()),
    totalRows: z.number().int().nonnegative(),
    /** CapabilityHandles still live at assessment time — revoked first, then deleted (§4). */
    activeHandles: z.number().int().nonnegative(),
    warnings: z.array(PurgeWarningWireSchema),
    /** §4 edge (b): users whose memberships were all in this workspace and who never activated
     *  (no password, no console session, nothing else referencing them) — deleted with it. */
    purgedUsers: z.array(PurgedUserWireSchema),
    principalIds: z.array(z.string()),
    taskIds: z.array(z.string()),
  })
  .strict();
export type PurgeWorkspaceResultWire = z.infer<typeof PurgeWorkspaceResultWireSchema>;

/** Why `purge_user` skipped one of the requested users. */
export const PurgeUserSkipReasonWireSchema = z.enum([
  'user_not_found',
  /** Has a password — a real account, never purgeable (disable it instead). */
  'activated',
  'platform_admin',
  /** Has logged into the console at least once (`user_sessions`). */
  'has_sessions',
  /** Holds a membership Principal that is not disabled — remove it first, or purge the
   *  workspace, which cascades the user (§4 edge (b)). */
  'active_membership',
  /** Something else references the row (a platform audit row, a settings version); audit only
   *  ever grows, so the user stays. */
  'referenced',
]);
export type PurgeUserSkipReasonWire = z.infer<typeof PurgeUserSkipReasonWireSchema>;

export const PurgeUserOutcomeWireSchema = z
  .object({
    userId: z.string(),
    /** `null` when the id matched no user. */
    login: z.string().nullable(),
    status: z.enum(['purged', 'skipped']),
    reason: PurgeUserSkipReasonWireSchema.optional(),
    /** Human-readable detail for `referenced` (which table). */
    detail: z.string().optional(),
  })
  .strict();
export type PurgeUserOutcomeWire = z.infer<typeof PurgeUserOutcomeWireSchema>;

/** `purge_user`: one outcome per requested id, in request order. A skipped user never fails the
 *  batch — the console reports the reasons next to each row. */
export const PurgeUsersResultWireSchema = z
  .object({
    outcomes: z.array(PurgeUserOutcomeWireSchema),
    purgedCount: z.number().int().nonnegative(),
  })
  .strict();
export type PurgeUsersResultWire = z.infer<typeof PurgeUsersResultWireSchema>;

// -------------------------------------------------------------------------------------------
// P-B1 (docs/platform-admin-design.md §6.3 集成): connectors (接入包), gate instances (门实例) and
// external runtimes as the platform plane sees them; the workspace-side "enable from the platform
// catalog" shapes live here too so the two planes share one vocabulary.
// -------------------------------------------------------------------------------------------

/** design §6.3 three-state, borrowed from cloudflare-os `ambientGatekeeperModes`: `disabled` (no new
 *  connections or enables), `self_serve` (a workspace owner may connect their own instance),
 *  `platform_preset` (the administrator runs the instances; workspaces enable them one-click). */
export const ConnectorModeWireSchema = z.enum(['disabled', 'self_serve', 'platform_preset']);
export type ConnectorModeWire = z.infer<typeof ConnectorModeWireSchema>;

export const GateTransportKindWireSchema = z.enum(['http', 'mcp', 'cli', 'ssh']);
export type GateTransportKindWire = z.infer<typeof GateTransportKindWireSchema>;

// CONNECTOR_NAME_PATTERN, GENERIC_CONNECTOR_NAMES and isGenericConnector live in
// gate-instance-fields.ts (S11 AA3c: an admin proposal's `gate_instance` takes the same fields as
// `create_gate_instance`, without wire/admin-proposal importing this module).
export {
  CONNECTOR_NAME_PATTERN,
  GATE_INSTANCE_TARGET_MAX_LENGTH,
  GENERIC_CONNECTOR_NAMES,
  gateInstanceCreateFields,
  isGenericConnector,
  refineGateInstanceCreate,
} from './gate-instance-fields.js';

export const ConnectorWireSchema = z
  .object({
    /** Stable connector name: a packaged gate's `GATE_CONNECTOR` (`docker`, `ragflow`), one of the
     *  generic kinds (`http`, `mcp`, `cli`, `ssh`, `GENERIC_CONNECTOR_NAMES`), or a name an
     *  administrator gave gate-host instances of one system (`create_gate_instance`'s
     *  `connector`). */
    name: z.string(),
    kind: GateTransportKindWireSchema,
    /** `true` for a gate this deployment ships as its own image (created by its first
     *  announcement, with a connector name other than the four generic kinds). `false` for the
     *  generic kinds and for a connector created for gate-host instances. */
    packaged: z.boolean(),
    mode: ConnectorModeWireSchema,
    /** Operation names refused on the next call for every instance of this connector. */
    disabledOperations: z.array(z.string()),
    /** Distinct Operation names across this connector's announced instances. */
    operationCount: z.number().int().nonnegative(),
    instanceCount: z.number().int().nonnegative(),
    /** P0b: gates workspaces connected themselves through this (generic) connector
     *  (`list_self_connections`), and how many of those the platform suspended. Always 0 for a
     *  packaged connector — `create_connection` only takes the four generic kinds. */
    selfConnectionCount: z.number().int().nonnegative(),
    suspendedSelfConnectionCount: z.number().int().nonnegative(),
    updatedAt: z.string().nullable(),
  })
  .strict();
export type ConnectorWire = z.infer<typeof ConnectorWireSchema>;

export const GateInstanceStatusWireSchema = z.enum(['discovered', 'enabled', 'disabled', 'lost']);
export type GateInstanceStatusWire = z.infer<typeof GateInstanceStatusWireSchema>;

/** `vetted` is the administrator's mark on a platform-run MCP instance (design §6.3 "MCP 信任分级");
 *  read at every approval decision, never frozen onto a connection. */
export const GateTrustWireSchema = z.enum(['byo', 'vetted']);
export type GateTrustWire = z.infer<typeof GateTrustWireSchema>;

/** `misconfigured` (legacy 1185): the gate runs and answers, and its own configuration refuses some
 *  of the Operations it lists, whatever their params are — an ssh gate with no policy file refuses
 *  every read. The others work, so nothing is held back for it; it is shown. */
export const GateHealthWireSchema = z.enum([
  'ok',
  'misconfigured',
  'unreachable',
  'unauthorized',
  'unknown',
]);
export type GateHealthWire = z.infer<typeof GateHealthWireSchema>;

/** Legacy J: a param an `http` Operation declares that only the gate sets — a request header that
 *  says who is calling, on whose account or where the call goes (`header`), a credential in the
 *  query string (`query`), a cookie (`cookie`), or a query parameter the binding fixes
 *  (`binding`). The gate refuses it on every call that passes it. */
export const GateOwnedParamWireSchema = z
  .object({
    param: z.string(),
    location: z.enum(['header', 'query', 'cookie', 'binding']),
  })
  .strict();
export type GateOwnedParamWire = z.infer<typeof GateOwnedParamWireSchema>;

/** S11 「门确认不存在」 A: the target's answers an observe-class Operation declares mean "the thing
 *  this call names does not exist" (`operationAbsentAnswers`, action-description.ts) — http
 *  statuses, or exit statuses of a cli / ssh command. */
export const OperationAbsentAnswersWireSchema = z.union([
  z.object({ statuses: z.array(z.number().int()) }).strict(),
  z.object({ exitCodes: z.array(z.number().int()) }).strict(),
]);
export type OperationAbsentAnswersWire = z.infer<typeof OperationAbsentAnswersWireSchema>;

/** S11 「门确认不存在」 B-a: who confirmed, publishing a version that declares `absentAnswers`, that
 *  the gate's credentials can see what such a call looks up (a person on the human channel), and
 *  when. A ChangePlan revision, which keeps the definition, carries its live version's. */
export const OperationAbsentAnswersReviewWireSchema = z
  .object({ reviewedBy: z.string(), reviewedAt: z.string() })
  .strict();
export type OperationAbsentAnswersReviewWire = z.infer<
  typeof OperationAbsentAnswersReviewWireSchema
>;

/** S11 「门确认不存在」 B-a: a gate's imported draft a bulk publish left unpublished because it
 *  declares answers that mean "does not exist" — a person publishes it with `publish_operation`,
 *  confirming them. */
export const AbsentAnswerDraftWireSchema = z
  .object({ name: z.string(), absentAnswers: OperationAbsentAnswersWireSchema })
  .strict();
export type AbsentAnswerDraftWire = z.infer<typeof AbsentAnswerDraftWireSchema>;

/** Legacy 198: a gate's imported draft a bulk publish left unpublished because its definition
 *  carries suspected credential values — a person publishes it with `publish_operation` and
 *  `credentialsReviewed: true`, as for any draft that carries them. `suspectedSecretPaths`: where
 *  in the definition, as field paths (at most 20), never a fragment of a value. */
export const CredentialDraftWireSchema = z
  .object({
    name: z.string(),
    suspectedSecretValues: z.number().int().positive(),
    suspectedSecretPaths: z.array(z.string()).max(20),
  })
  .strict();
export type CredentialDraftWire = z.infer<typeof CredentialDraftWireSchema>;

/** One announced Operation, as the gate described it (a subset of `OperationSchema`). */
export const GateOperationSummaryWireSchema = z
  .object({
    name: z.string(),
    mode: z.enum(['observe', 'execute']),
    blastRadius: z.string(),
    autoApprovable: z.boolean(),
    readOnlyHint: z.boolean().nullable(),
    destructiveHint: z.boolean().nullable(),
    idempotentHint: z.boolean().nullable(),
    /** Console G4: present when the entry declares a param only the gate sets — the bulk publish
     *  leaves it a draft and `publish_operation` refuses it until the gate's manifest drops it. */
    gateOwnedParams: z.array(GateOwnedParamWireSchema).optional(),
    /** Legacy 477: the answers the definition declares mean "does not exist"
     *  (`operationAbsentAnswers`) — present only when it declares some, so a reviewer of an
     *  announced manifest sees what an Operation would read as absent. */
    absentAnswers: OperationAbsentAnswersWireSchema.optional(),
  })
  .strict();
export type GateOperationSummaryWire = z.infer<typeof GateOperationSummaryWireSchema>;

/** P-B2a (决定 ⑦): what the administrator typed when creating a gate-host instance — the gate host
 *  builds the transport and credential resolver from exactly this, nothing more. Never a credential. */
export const GateHostedDefinitionWireSchema = z
  .object({
    transportKind: z.enum(['http', 'mcp']),
    /** The target system’s base URL (http) or MCP endpoint (mcp). */
    target: z.string().url(),
    /** `shared`: one credential for the whole instance, stored under the shared slot by an
     *  administrator; `connected_account`: one per Principal, entered by each member. Either way the
     *  credential goes browser → gate host directly (决定 ⑩). */
    credentialMode: GateCredentialModeSchema,
    /** http: the OpenAPI document URL the host imports Operations from; mcp: `null` (tools/list on
     *  the target). `null` too for an instance made from a preset (`preset`). */
    manifestSource: z.string().url().nullable(),
    /** S11 P1-F: the connector preset (`ConnectorPresetWire`) the instance was created from — its
     *  Operations are the preset's, handed to the gate host with the definition (never imported
     *  from the target), and its connector is the preset's name. Absent for every other instance. */
    preset: z.string().regex(CONNECTOR_NAME_PATTERN).optional(),
  })
  .strict();
export type GateHostedDefinitionWire = z.infer<typeof GateHostedDefinitionWireSchema>;

/** S11 P1-F: a connector preset — a template this deployment ships (`connectors/<name>/` in the
 *  kernel image) for a gate-host instance of one system: its transport, credential mode and
 *  Operations, never an address or a credential. A platform administrator creates an instance from
 *  it with `create_gate_instance`'s `preset`, typing the address only; the credential is entered on
 *  the gate host afterwards, like any instance's. */
export const ConnectorPresetWireSchema = z
  .object({
    /** The preset's name, which is also the connector its instances join (`ragflow`). */
    name: z.string(),
    displayName: z.string(),
    /** What the system does for the platform, in a sentence an administrator reads. */
    summary: z.string(),
    transportKind: z.enum(['http', 'mcp']),
    credentialMode: GateCredentialModeSchema,
    /** What the address field takes, and which credential to enter after creating, in plain words. */
    targetHint: z.string(),
    credentialHint: z.string(),
    /** The Operations an instance made from it announces, as the gate will describe them. */
    operations: z.array(GateOperationSummaryWireSchema),
    /** The connector of this name belongs to a packaged gate this deployment runs: the system is
     *  already connected that way, and `create_gate_instance` refuses a preset instance beside it
     *  (409 `connector_packaged`). */
    packagedConnector: z.boolean(),
    /** Gate instances already in its connector (any status). */
    instanceCount: z.number().int().nonnegative(),
  })
  .strict();
export type ConnectorPresetWire = z.infer<typeof ConnectorPresetWireSchema>;

/** S8 W3-K1 (leftover 79; every field since STATUS leftover 344): an Operation's governance —
 *  everything about how a call of it is reviewed that the workspace or the gate may change without
 *  changing what the gate runs — as `refresh_operation_governance` reads and writes it and every
 *  confirm compares it (`governance/gatekeepers/governance-fields.ts`'s `OperationGovernanceFields`
 *  is this same shape on the kernel side). `reads` / `writes`: the object types a call reads and
 *  writes; the three hints are an MCP tool's own annotations, `null` when it declares none. */
export const OperationGovernanceFieldsWireSchema = z
  .object({
    mode: OperationModeSchema,
    blastRadius: BlastRadiusSchema,
    autoApprovable: z.boolean(),
    awaitDecision: z.boolean(),
    reads: z.array(z.string()),
    writes: z.array(z.string()),
    readOnlyHint: z.boolean().nullable(),
    destructiveHint: z.boolean().nullable(),
    idempotentHint: z.boolean().nullable(),
    /** S11 GO12: the one instance a call acts on — `objectType`, and the params whose values, in
     *  order, are its identity (`@nexttime/shared` `OperationTargetSchema`). `null`: a call is
     *  ordered against every call of its Gatekeeper. */
    target: z
      .object({ objectType: z.string(), params: z.array(z.string()) })
      .strict()
      .nullable(),
  })
  .strict();
export type OperationGovernanceFieldsWire = z.infer<typeof OperationGovernanceFieldsWireSchema>;

/** R-19 (decision D-17): the one direction a change to those fields takes, decided by the kernel
 *  (`governance/gatekeepers/governance-fields.ts`'s `operationGovernanceChangeDirection`, field by
 *  field by the same rules the change-plan classifier applies to an Operation,
 *  `OPERATION_FIELD_RULES`) and never re-derived by a client. `loosened`: every changed field lowers
 *  the friction (a lower blast radius, auto-approvable false → true, execute → observe, no longer
 *  awaiting the decision, more types read or written, an MCP hint that lets auto-approval apply,
 *  any change of the read-only hint); `tightened`: every changed field raises it or is proven not
 *  to lower it; `mixed`: some of each, so it loosens at least one field; `neutral`: none changed. */
export const OperationGovernanceChangeDirectionSchema = z.enum([
  'loosened',
  'tightened',
  'mixed',
  'neutral',
]);
export type OperationGovernanceChangeDirectionWire = z.infer<
  typeof OperationGovernanceChangeDirectionSchema
>;

/** R-19 (D-17): an Operation's governance fields before and after a change a human is asked to
 *  confirm (a catalog publish, the wizard's reclassification), with the kernel's direction. */
export const OperationGovernanceChangeWireSchema = z
  .object({
    before: OperationGovernanceFieldsWireSchema,
    after: OperationGovernanceFieldsWireSchema,
    direction: OperationGovernanceChangeDirectionSchema,
  })
  .strict();
export type OperationGovernanceChangeWire = z.infer<typeof OperationGovernanceChangeWireSchema>;

/** R-18 (decision D-18): one Operation an already-decided gate re-announced differently from the
 *  manifest in effect. `before` / `after` / `direction` cover the governance fields;
 *  `otherChangedFields` names any other changed field of the announced Operation (`binding`,
 *  `params_schema`, `reversibility`, …; never `description`, which is not reviewed). */
export const PendingGateManifestChangeWireSchema = OperationGovernanceChangeWireSchema.extend({
  name: z.string(),
  otherChangedFields: z.array(z.string()),
  /** Review #501 on #571 ③: the params the *announced* definition declares that only the gate sets
   *  (`GateOperationSummaryWire.gateOwnedParams`'s judgment). Present only when there are some:
   *  once adopted, the revision each enabling workspace opens for this Operation is held back as
   *  an unpublished draft. */
  gateOwnedParams: z.array(GateOwnedParamWireSchema).optional(),
  /** Legacy 477: when `binding` is in `otherChangedFields`, which of its keys changed (sorted) —
   *  names only, from the binding schema (`OPERATION_BINDING_KEYS`), never their values. Review
   *  #501 on #1485: a change to the answers that mean "does not exist" alone and the same change
   *  with the path moved read differently. */
  bindingChangedFields: z.array(z.enum(OPERATION_BINDING_KEYS)).optional(),
  /** Legacy 477: the answers that mean "does not exist" before and after (`null`: none declared —
   *  an execute-class Operation cannot declare any, `OperationSchema` refuses it). Present only
   *  when they differ. */
  absentAnswers: z
    .object({
      before: OperationAbsentAnswersWireSchema.nullable(),
      after: OperationAbsentAnswersWireSchema.nullable(),
    })
    .strict()
    .optional(),
}).strict();
export type PendingGateManifestChangeWire = z.infer<typeof PendingGateManifestChangeWireSchema>;

/** R-18 (D-18): a manifest an `enabled` / `disabled` gate announced that changes its Operation set
 *  or a reviewed field. It is held here and the manifest in effect (`operations`) stays until a
 *  platform administrator confirms it with `confirm_gate_manifest`, passing back this `digest` —
 *  a newer announce replaces the pending one (and its digest), so a confirm only ever adopts what
 *  was shown. An unchanged re-announce (a gate restart) never creates one. */
export const PendingGateManifestWireSchema = z
  .object({
    digest: z.string(),
    announcedAt: z.string(),
    operationCount: z.number().int().nonnegative(),
    added: z.array(GateOperationSummaryWireSchema),
    removed: z.array(GateOperationSummaryWireSchema),
    changed: z.array(PendingGateManifestChangeWireSchema),
    /** Legacy K (UX acceptance of #538): Operations of the manifest in effect that this
     *  announcement defines differently (binding, params, result mapping, mode, reversibility) or
     *  drops. The gate already runs the announcement, so it refuses calls to these until the
     *  announcement is adopted and each enabling workspace publishes the revision it opens
     *  (`application/gates/definition-drift.ts`). Empty when only governance fields changed:
     *  those wait for the confirm, and calls keep running meanwhile. */
    refusedOperations: z.array(z.string()),
  })
  .strict();
export type PendingGateManifestWire = z.infer<typeof PendingGateManifestWireSchema>;

/** Legacy 223: a workspace that enabled a platform gate instance and still publishes, for some of
 *  its Operations, another definition than the one the gate runs from the manifest in effect —
 *  after the platform adopted a new manifest, until the workspace aligns
 *  (`refresh_operation_governance`) and publishes the revisions. The gate refuses calls to these
 *  meanwhile. A cross-plane read the platform administrator gets on its own gate instances: the
 *  workspace's name and the Operation names only, never a definition, a draft or who published it
 *  (`application/gates/awaiting-workspaces.ts`). */
export const GateAwaitingWorkspaceWireSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    /** The Operation names, sorted: each in the manifest in effect, published in this workspace
     *  under another definition, not cut off by the connector's deny list, and fixable by the
     *  workspace (a definition only the gate's maintainer can change is not listed). */
    operations: z.array(z.string()),
  })
  .strict();
export type GateAwaitingWorkspaceWire = z.infer<typeof GateAwaitingWorkspaceWireSchema>;

export const GateInstanceWireSchema = z
  .object({
    /** `GATE_ID`: the stable identity the gate announces itself with (compose config, not a display
     *  name — a second container cannot take over an enabled gate by reusing its name). */
    gateId: z.string(),
    connector: z.string(),
    displayName: z.string(),
    transportKind: GateTransportKindWireSchema,
    target: z.string(),
    endpoint: z.string(),
    status: GateInstanceStatusWireSchema,
    trust: GateTrustWireSchema,
    health: GateHealthWireSchema,
    /** Legacy 1185: the Operations the gate says its own configuration refuses. Present exactly when
     *  `health` is `misconfigured`, and then at least one. */
    unusableOperations: z.array(z.string()).optional(),
    lastSeenAt: z.string().nullable(),
    lastCheckedAt: z.string().nullable(),
    operationCount: z.number().int().nonnegative(),
    /** Workspaces that enabled this instance (`workspace_gate_links`). */
    enabledWorkspaceCount: z.number().int().nonnegative(),
    /** S8 W1-C (leftover 48 "GateInstanceWire 只有 enabledWorkspaceCount 无工作区列表"; ui-audit
     *  PI3): up to `ENABLING_WORKSPACES_LIMIT` (`application/gates/store.ts`) of the workspaces
     *  that enabled this instance, newest link first — platform-admin reads only, as today
     *  (`enabledWorkspaceCount` already was). `enabledWorkspaceCount` stays the true total even
     *  when this list is truncated. Optional (never omitted by the real handler, always at least
     *  `[]`) purely so a pre-existing `GateInstanceWire`-shaped fixture/literal elsewhere in the
     *  monorepo that predates this field still type-checks without every call site changing. */
    enablingWorkspaces: z.array(z.object({ id: z.string(), name: z.string() }).strict()).optional(),
    operations: z.array(GateOperationSummaryWireSchema),
    /** P-B2a: created by an administrator and served by the generic gate host (决定 ⑦); `false` for a
     *  packaged gate that announced itself. */
    hosted: z.boolean(),
    definition: GateHostedDefinitionWireSchema.nullable(),
    /** R-18 (D-18): the announced manifest awaiting an administrator's confirmation, `null` when
     *  none. Optional only so older fixtures still type-check; the real handler always sets it. */
    pendingManifest: PendingGateManifestWireSchema.nullable().optional(),
    /** Legacy 1153: which targets this gate's change Operations may act on, `null` when the gate
     *  announces no such scope (every gate but the Docker one, and a Docker gate older than it).
     *  Optional only so older fixtures still type-check; the real handler always sets it. */
    changeScope: GateChangeScopeWireSchema.nullable().optional(),
    /** Legacy 1164: which of the platform's own services this gate may read the log of, `null` when
     *  the gate announces no such scope and no list was ever set (every gate but the Docker one,
     *  and a Docker gate older than it, which reads them all). Optional only so older fixtures
     *  still type-check; the real handler always sets it. */
    logScope: GateLogScopeWireSchema.nullable().optional(),
    /** Legacy 223: up to `ENABLING_WORKSPACES_LIMIT` (`application/gates/store.ts`) of the
     *  workspaces whose calls to some of this instance's Operations the gate refuses until they
     *  align and publish (`GateAwaitingWorkspaceWireSchema`), by name. Only the platform
     *  capabilities (`list_gate_instances`, `get_gate_instance`, `update_gate_instance`,
     *  `confirm_gate_manifest`, `create_gate_instance`) set it; absent anywhere else. */
    awaitingWorkspaces: z.array(GateAwaitingWorkspaceWireSchema).optional(),
    /** Legacy 223: how many workspaces `awaitingWorkspaces` would list uncut. Set with it. */
    awaitingWorkspaceCount: z.number().int().nonnegative().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type GateInstanceWire = z.infer<typeof GateInstanceWireSchema>;

export const GateInstanceTestResultWireSchema = z
  .object({
    gateId: z.string(),
    health: GateHealthWireSchema,
    /** As `GateInstanceWire.unusableOperations`, from this answer (legacy 1185). */
    unusableOperations: z.array(z.string()).optional(),
    /** Operations the gate described just now; `null` when it could not be reached. */
    describedOperationCount: z.number().int().nonnegative().nullable(),
    checkedAt: z.string(),
  })
  .strict();
export type GateInstanceTestResultWire = z.infer<typeof GateInstanceTestResultWireSchema>;

/** One external runtime = a `service` Principal's live session (Claude Code, a local pi over
 *  `/mcp`, a collector) — listed across workspaces for inventory and revocation (design §6.3). */
export const ExternalRuntimeWireSchema = z
  .object({
    workspaceId: z.string(),
    workspaceName: z.string(),
    principalId: z.string(),
    displayName: z.string().nullable(),
    sessionId: z.string(),
    sessionKind: z.string(),
    status: z.string(),
    createdAt: z.string(),
    expiresAt: z.string().nullable(),
    /** Legacy 904: the session's short id (`sessionShortId`) and the note the person gave when
     *  issuing its Handle (`issue_handle` / `issue_service_handle` `note`, null without one) —
     *  as `list_handles` shows them, so two sessions of the same kind and member can be told
     *  apart before one is revoked. */
    sessionShortId: z.string(),
    sessionNote: z.string().nullable(),
  })
  .strict();
export type ExternalRuntimeWire = z.infer<typeof ExternalRuntimeWireSchema>;

export const RevokeExternalRuntimeResultWireSchema = z
  .object({ workspaceId: z.string(), sessionId: z.string(), revoked: z.boolean() })
  .strict();
export type RevokeExternalRuntimeResultWire = z.infer<typeof RevokeExternalRuntimeResultWireSchema>;

/** P0b (STATUS leftover 118 remainder ①): a gate a workspace connected itself (`create_connection`),
 *  as the platform sees it — the origin record the one landing path writes. The catalog twin is a
 *  gate instance's workspace link. Suspending it is the platform's cut-off: every Operation of that
 *  Gatekeeper is refused as disabled by the platform until it is resumed. */
export const SelfConnectionWireSchema = z
  .object({
    workspaceId: z.string(),
    workspaceName: z.string(),
    gatekeeperId: z.string(),
    /** The generic connector of its transport kind (`http` / `mcp` / `cli` / `ssh`). */
    connector: z.string(),
    /** `target` and `endpoint`: scheme, host and port only (the kernel's `gateAddressOrigin`) —
     *  the path, query and fragment are the workspace's, shown only in its own views. */
    target: z.string(),
    endpoint: z.string(),
    /** Who connected it; `null` for one recorded when this list was introduced (core 0045's
     *  backfill), whose author the old paths did not keep here. */
    connectedByName: z.string().nullable(),
    connectedAt: z.string(),
    suspendedAt: z.string().nullable(),
    suspendedByLogin: z.string().nullable(),
    suspensionReason: z.string().nullable(),
    /** Set when its address is a platform gate instance's (connected before that check existed):
     *  calls to it carry the platform's credential for that instance, so it is worth a look. */
    catalogGateId: z.string().nullable(),
  })
  .strict();
export type SelfConnectionWire = z.infer<typeof SelfConnectionWireSchema>;

/** Workspace side (`list_available_gate_instances`): a platform gate instance an owner may enable
 *  here, with whether this workspace already did. */
export const AvailableGateInstanceWireSchema = z
  .object({
    gateId: z.string(),
    connector: z.string(),
    displayName: z.string(),
    transportKind: GateTransportKindWireSchema,
    target: z.string(),
    status: GateInstanceStatusWireSchema,
    trust: GateTrustWireSchema,
    health: GateHealthWireSchema,
    operationCount: z.number().int().nonnegative(),
    /** Set when this workspace already enabled it: the workspace's Gatekeeper object id. */
    gatekeeperId: z.string().nullable(),
    /** C-011: it enabled it, and its owner has detached it since (`detach_gatekeeper`) — brought
     *  back with `reattach_gatekeeper`, not by enabling it again. Absent otherwise. */
    detached: z.literal(true).optional(),
    /** Legacy 1025: how a gate-host instance takes its credential (`GateHostedDefinitionWire`) —
     *  `connected_account`: each member enters their own (`issue_gate_credential_token`, the
     *  console's 「录入我的凭证」, offered for these only); `shared`: one an administrator enters.
     *  `null` for an instance a packaged gate announced: its credential is that gate's own. */
    credentialMode: GateCredentialModeSchema.nullable(),
    /** Legacy 254: the caller's own open request that the owner enable it
     *  (`request_gate_instance_enable`), while there is one — what the console's 「已申请」 reads
     *  back after a reload. Absent otherwise. */
    myEnableRequest: z.object({ id: z.string(), requestedAt: z.string() }).strict().optional(),
  })
  .strict();
export type AvailableGateInstanceWire = z.infer<typeof AvailableGateInstanceWireSchema>;

/** One field's before/after when linking an existing Gatekeeper (S8 W2-K2, leftover 73, ui-audit
 *  J3/J4/B7): the value the legacy Object was registered with vs. the platform gate instance's own
 *  announced value. Present in `GateLinkDriftWireSchema` only for a field that actually differs —
 *  `enable_gate_instance` never rewrites either side (link only), so this is presentational, for a
 *  human to decide whether to act on it (e.g. re-register, or accept the drift). */
export const GateLinkDriftFieldWireSchema = z
  .object({ existing: z.string(), instance: z.string() })
  .strict();
export type GateLinkDriftFieldWire = z.infer<typeof GateLinkDriftFieldWireSchema>;

export const GateLinkDriftWireSchema = z
  .object({
    name: GateLinkDriftFieldWireSchema.optional(),
    target: GateLinkDriftFieldWireSchema.optional(),
    transportKind: GateLinkDriftFieldWireSchema.optional(),
  })
  .strict();
export type GateLinkDriftWire = z.infer<typeof GateLinkDriftWireSchema>;

/** Legacy J: a gate's imported draft a bulk publish left unpublished, and the params that kept it
 *  back. It stays a draft until the gate's manifest drops them (then a refresh rewrites it). */
export const GateOwnedParamDraftWireSchema = z
  .object({ name: z.string(), params: z.array(GateOwnedParamWireSchema) })
  .strict();
export type GateOwnedParamDraftWire = z.infer<typeof GateOwnedParamDraftWireSchema>;

export const EnableGateInstanceResultWireSchema = z
  .object({
    gateId: z.string(),
    gatekeeperId: z.string(),
    publishedOperationNames: z.array(z.string()),
    skippedOperationNames: z.array(z.string()),
    /** Legacy J: imported drafts left unpublished because they declare a gate-owned param. */
    gateOwnedParamDrafts: z.array(GateOwnedParamDraftWireSchema),
    /** S11 「门确认不存在」 B-a: imported drafts left unpublished because they declare answers that
     *  mean "does not exist" (`publish_operation` with the confirmation publishes each). */
    absentAnswerDrafts: z.array(AbsentAnswerDraftWireSchema),
    /** Legacy 198: imported drafts left unpublished because their definitions carry suspected
     *  credential values (`publish_operation` with `credentialsReviewed` publishes each). */
    credentialDrafts: z.array(CredentialDraftWireSchema),
    /** S8 W2-K2: `true` only when this call linked a pre-existing Gatekeeper (found by endpoint,
     *  §"association key") instead of registering a new one — including the idempotent-relink
     *  case. `false` for a fresh registration, and for the pre-existing-`workspace_gate_links`-row
     *  short-circuit (this call made no link decision at all, it just returned the prior one). */
    linkedExisting: z.boolean(),
    /** Present only when `linkedExisting` is `true` — which of name/target/transportKind differ
     *  between the linked Object and the instance (empty object if none do). */
    drift: GateLinkDriftWireSchema.optional(),
    /** Legacy 254: the open requests that the owner enable this gate instance
     *  (`request_gate_instance_enable`) this call completed — each now `completed` with this
     *  Gatekeeper, audited `connection.request_completed`. Absent when there were none. */
    completedConnectionRequestIds: z.array(z.string()).optional(),
  })
  .strict();
export type EnableGateInstanceResultWire = z.infer<typeof EnableGateInstanceResultWireSchema>;

// -------------------------------------------------------------------------------------------
// preview_gate_instance_enable (S8 W2-K2, audit J3 "没有预览或确认"): the console ConfirmTier's
// read model for `enable_gate_instance` — same decision, same `wouldLink`/manifest-classification
// functions, writes nothing (gate-instance-handlers.ts's own doc comment has the full contract).
// -------------------------------------------------------------------------------------------

export const GateInstanceEnablePreviewOperationWireSchema = z
  .object({
    name: z.string(),
    mode: OperationModeSchema,
    blastRadius: BlastRadiusSchema,
    autoApprovable: z.boolean(),
    /** Absent when the announced Operation itself has no description (`OperationSchema.description`
     *  is optional — see that schema's own doc comment). */
    description: z.string().optional(),
    /** Legacy J (console G4, legacy 219): the params the announced definition declares that only
     *  the gate sets. Present only when there are some: enabling (or a bulk publish) leaves this
     *  Operation an unpublished draft, listed in `gateOwnedParamDrafts`, until the gate's manifest
     *  drops them. */
    gateOwnedParams: z.array(GateOwnedParamWireSchema).optional(),
    /** S11 「门确认不存在」 B-a: the answers the announced definition declares mean "does not
     *  exist". Present only when it declares some: enabling leaves this Operation an unpublished
     *  draft, listed in `absentAnswerDrafts`, for a person to publish confirming them. */
    absentAnswers: OperationAbsentAnswersWireSchema.optional(),
    /** Legacy 198: how many suspected credential values the announced definition carries. Present
     *  only when it carries some: enabling (or a bulk publish) leaves this Operation an unpublished
     *  draft, listed in `credentialDrafts`, for a person to publish confirming them. */
    suspectedSecretValues: z.number().int().positive().optional(),
    /** Present when this workspace already holds an unpublished draft of this Operation for the
     *  linked Gatekeeper — e.g. one a bulk publish held back for a gate-owned param. `rewritable`
     *  is `true` when `refresh_operation_governance` would rewrite it to the announced entry: it is
     *  the gate's own (`import`-origin) draft and the announcement differs from it (the same
     *  judgment, `importDraftDiffersFromAnnounced`). An agent's or person's proposal is never
     *  rewritten. `fromGate` (review #501 on #571 ①) says which kind the draft is: `true` for the
     *  gate's own import, `false` for a proposal the align never rewrites — so a console can tell
     *  "the gate has not changed yet" from "this draft is not the gate's" when `rewritable` is
     *  false. Absent from an older kernel. */
    pendingDraft: z
      .object({ rewritable: z.boolean(), fromGate: z.boolean().optional() })
      .strict()
      .optional(),
  })
  .strict();
export type GateInstanceEnablePreviewOperationWire = z.infer<
  typeof GateInstanceEnablePreviewOperationWireSchema
>;

export const GateInstanceEnablePreviewOperationPresentWireSchema = z
  .object({
    name: z.string(),
    /** The deployed Operation's own current governance fields (plus its `status` — always
     *  `published` or `deprecated`; `importManifest`'s own draft-vs-terminal split is exactly why
     *  a `draft` row is never in this list — see the module doc comment on the handler). */
    existing: OperationGovernanceFieldsWireSchema.extend({
      status: PublishableStatusSchema,
    }).strict(),
    /** What the gate's manifest announces for the same name right now. */
    announced: OperationGovernanceFieldsWireSchema,
    /** `true` when `existing` and `announced` disagree on a governance field (`reads` / `writes` as
     *  sets) — CO2's "deployed Operation whose fields no longer match the announced manifest" case. Surfaced
     *  here; `refresh_operation_governance` (leftover 79) is the owner-authorized capability that
     *  actually corrects it — never done by this preview or by `enable_gate_instance` itself. */
    differs: z.boolean(),
    /** R-19 (D-17): which way aligning this Operation to the announcement moves its governance —
     *  the kernel's own classification, `neutral` exactly when `differs` is `false`. */
    direction: OperationGovernanceChangeDirectionSchema,
    /** Legacy K: `true` when the gate announces another definition of this Operation (binding,
     *  params_schema, result_mapping, mode or reversibility; blast_radius for ssh) than the one
     *  deployed. The gate refuses every call made under the deployed one
     *  (`operation_definition_mismatch`) until a revision carrying the announced definition is
     *  published: `refresh_operation_governance` opens that revision as a draft for an owner to
     *  publish. Independent of `differs`, which compares only the governance fields. */
    definitionDiffers: z.boolean(),
    /** Review #493 on #612 (M1, `preview_gatekeeper_resync` only): this governance change loosens
     *  something and comes from a self-connected gate's own description, which nobody reviewed —
     *  `refresh_operation_governance` does not apply it in place but opens a revision draft that
     *  carries it (published rows), so it takes effect only once an owner publishes that draft.
     *  On a deprecated row no revision opens and the change is not written at all (legacy 345).
     *  Absent when the change is applied in place (a tightening, or any platform manifest). */
    governanceByRevision: z.literal(true).optional(),
    /** Review #501 on #571 ③ (the workspace side): the params the announced definition declares
     *  that only the gate sets. Present only when there are some — the revision an align opens for
     *  a `definitionDiffers` entry would then be held back as an unpublished draft. */
    gateOwnedParams: z.array(GateOwnedParamWireSchema).optional(),
  })
  .strict();
export type GateInstanceEnablePreviewOperationPresentWire = z.infer<
  typeof GateInstanceEnablePreviewOperationPresentWireSchema
>;

export const PreviewGateInstanceEnableResultWireSchema = z
  .object({
    gateId: z.string(),
    /** `null` when enabling would register a new Gatekeeper (no endpoint match) or would refuse
     *  as ambiguous (more than one match — see `ambiguousCandidates`). */
    wouldLink: z
      .object({ gatekeeperId: z.string(), drift: GateLinkDriftWireSchema })
      .strict()
      .nullable(),
    /** Non-empty only when more than one existing Gatekeeper in this workspace shares the
     *  instance's endpoint — `enable_gate_instance` would refuse with `ambiguous_existing_gatekeeper`
     *  rather than guess; empty otherwise. */
    ambiguousCandidates: z.array(z.string()),
    operationsToImport: z.array(GateInstanceEnablePreviewOperationWireSchema),
    operationsAlreadyPresent: z.array(GateInstanceEnablePreviewOperationPresentWireSchema),
    /** R-18 (D-18): the digest of the manifest in effect this preview was computed from.
     *  `refresh_operation_governance` requires it back and `enable_gate_instance` accepts it; both
     *  refuse `manifest_changed` when the manifest in effect is no longer the one shown. */
    manifestDigest: z.string(),
    /** Legacy K (UX acceptance of #538): the gate already runs a manifest the platform has not
     *  adopted, and it defines these Operations (listed above, to import or already deployed)
     *  differently from the manifest in effect — so calls to them are refused, and nothing this
     *  workspace aligns or publishes can fix that until a platform admin adopts it (Integrations).
     *  `null` when no listed Operation is affected (`application/gates/definition-drift.ts`).
     *  `dropped` (UX acceptance of #579, legacy 297): the subset of `operations` the held
     *  manifest no longer lists — adopting removes them rather than bringing their calls back.
     *  Present only when non-empty. */
    awaitingPlatformAdoption: z
      .object({
        announcedAt: z.string(),
        operations: z.array(z.string()),
        dropped: z.array(z.string()).optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type PreviewGateInstanceEnableResultWire = z.infer<
  typeof PreviewGateInstanceEnableResultWireSchema
>;

// -------------------------------------------------------------------------------------------
// preview_gatekeeper_resync (legacy 214): the same comparison for a gate the workspace connected
// itself — re-described from the gate's own `describe_operations` instead of a platform manifest.
// -------------------------------------------------------------------------------------------

export const PreviewGatekeeperResyncResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    /** Digest of the description this preview was computed from — `refresh_operation_governance`
     *  requires it back and refuses `manifest_changed` when the gate describes something else by
     *  then. */
    manifestDigest: z.string(),
    /** What the gate describes that this Gatekeeper holds no row for (no `pendingDraft`: the
     *  resync imports it as a draft) or holds only a draft of (`pendingDraft`, as in
     *  `preview_gate_instance_enable`). */
    operationsToImport: z.array(GateInstanceEnablePreviewOperationWireSchema),
    operationsAlreadyPresent: z.array(GateInstanceEnablePreviewOperationPresentWireSchema),
    /** Published Operations of this Gatekeeper the gate no longer describes — it refuses calls to
     *  them; the resync writes nothing for them. Sorted. */
    notDescribed: z.array(z.string()),
  })
  .strict();
export type PreviewGatekeeperResyncResultWire = z.infer<
  typeof PreviewGatekeeperResyncResultWireSchema
>;

// -------------------------------------------------------------------------------------------
// refresh_operation_governance (S8 W3-K1, leftover 79, audit CO2): the write half of the preview
// above — applies the announced manifest's governance fields to every selected Operation whose
// fields differ, in place (governance/gatekeepers/manifest.ts's own doc comment on why).
// -------------------------------------------------------------------------------------------

export const OperationGovernanceDirectionSchema = z.enum(['loosened', 'tightened', 'mixed']);
export type OperationGovernanceDirectionWire = z.infer<typeof OperationGovernanceDirectionSchema>;

export const RefreshedOperationGovernanceWireSchema = z
  .object({
    name: z.string(),
    before: OperationGovernanceFieldsWireSchema,
    after: OperationGovernanceFieldsWireSchema,
    direction: OperationGovernanceDirectionSchema,
  })
  .strict();
export type RefreshedOperationGovernanceWire = z.infer<
  typeof RefreshedOperationGovernanceWireSchema
>;

/** Legacy K: a draft `refresh_operation_governance` wrote (origin `import`, at `version`) carrying
 *  the announced entry — a revision opened for a published Operation whose announced definition
 *  changed, or the gate's own pending draft rewritten to it. It is published like any other draft
 *  (`publish_operation` / `publish_manifest`), which replaces the live version. */
export const OperationRevisionDraftWireSchema = z
  .object({
    name: z.string(),
    version: z.number().int().positive(),
  })
  .strict();
export type OperationRevisionDraftWire = z.infer<typeof OperationRevisionDraftWireSchema>;

export const RefreshOperationGovernanceResultWireSchema = z
  .object({
    gatekeeperId: z.string(),
    refreshed: z.array(RefreshedOperationGovernanceWireSchema),
    revisionDrafts: z.array(OperationRevisionDraftWireSchema),
    /** Every selected (or, when `operationNames` was omitted, every announced) Operation name that
     *  was neither refreshed nor given a draft — already matching the manifest, with no row at
     *  all, or a pending draft that is an agent's or a person's proposal (never overwritten) or
     *  already the announced entry. */
    unchanged: z.array(z.string()),
  })
  .strict();
export type RefreshOperationGovernanceResultWire = z.infer<
  typeof RefreshOperationGovernanceResultWireSchema
>;

/** P-B2a (决定 ⑩): the 5-minute platform JWT the browser presents to the gate host when it posts a
 *  credential straight there. `url` is same-origin (Caddy `/gate-host/*`); `onBehalfOf` is the slot the
 *  token may write (`__shared__` or the caller’s Principal id) — the host takes it from the token. */
export const GateHostTokenWireSchema = z
  .object({
    gateId: z.string(),
    token: z.string(),
    url: z.string(),
    onBehalfOf: z.string(),
    credentialMode: GateCredentialModeSchema,
    expiresAt: z.string(),
  })
  .strict();
export type GateHostTokenWire = z.infer<typeof GateHostTokenWireSchema>;

export const DeleteGateInstanceResultWireSchema = z
  .object({ gateId: z.string(), deleted: z.literal(true) })
  .strict();
export type DeleteGateInstanceResultWire = z.infer<typeof DeleteGateInstanceResultWireSchema>;

// -------------------------------------------------------------------------------------------
// S7-E (docs/platform-admin-design.md §6.5 / §6.7, development-tasks.md §5d S7-E 决定 E1–E4):
// the runtime layer (active image, image inventory, resident-container rebuild derivation, pi
// drift) and platform status (service health, 30-day llm_usage rollup, backup posture). Mirrors
// `application/platform/runtime.ts` (kernel) and `worker-supervisor`'s own `GET /images` /
// `GET /residents` shapes one level up (camelCase, no snake_case, no raw Docker fields beyond
// what a human/the console needs).
// -------------------------------------------------------------------------------------------

/** One runtime image worker-supervisor knows about (`GET /images` — only images carrying every
 *  `ai.nexttime.*` platform label). `id` is Docker's own image id (`sha256:...`) — for a locally
 *  built, never-pushed image (this platform never pushes `nexttime-ai-worker-runtime` to a
 *  registry) there is no meaningful registry digest, so `id` **is** what "镜像 digest" means
 *  throughout this API: the same tag rebuilt with different content always gets a different `id`,
 *  which is exactly the signal `runtime_inventory`'s "待重建" derivation (E2) needs and a
 *  `RepoDigests`-based field (empty for an unpushed image) could not give. */
export const RuntimeImageWireSchema = z
  .object({
    id: z.string(),
    tags: z.array(z.string()),
    createdAt: z.string(),
    /** `ai.nexttime.pi-version` label, when present. */
    piVersion: z.string().nullable(),
    /** `ai.nexttime.platform-extension-version` label, when present. */
    platformExtensionVersion: z.string().nullable(),
    /** `ai.nexttime.built-from` label, when present (a git ref / commit the build was cut from). */
    builtFrom: z.string().nullable(),
    labels: z.record(z.string(), z.string()),
    /** P1-a hotfix, revised by review follow-up (PR #233): whether any of this image's own `tags`,
     *  normalized (Docker's own implicit `:latest` — `normalizeImageRef`), is in worker-supervisor's
     *  `allowedImages` (`GET /images`, `config.taskImageAllowlist`, itself normalized). Equivalent
     *  to `activatableRef !== null`; kept as its own field since it predates `activatableRef` and
     *  reads more directly for a simple disabled/enabled check. `false` for an untagged image (a
     *  rebuild that overwrote its old tag, leaving only a digest — digests are never allowlisted)
     *  as well as for a tagged-but-not-allowlisted one; the console disables "设为活动" accordingly
     *  rather than letting the call 409 `image_not_allowed`. */
    allowed: z.boolean(),
    /** Review follow-up (PR #233): the first of this image's own `tags` whose normalized form is
     *  allowlisted — a literal entry of `tags`, never a synthesized/normalized string, so it always
     *  passes `set_active_runtime_image`'s own exact-match inventory check when the console sends
     *  it back verbatim. `null` when `allowed` is `false`. The console sends this instead of
     *  `tags[0] ?? id` — an untagged image's `id` is a digest, which can never be allowlisted, and
     *  `tags[0]` alone does not account for Docker's own implicit `:latest` on the allowlist side. */
    activatableRef: z.string().nullable(),
    /** STATUS leftover 422 (whitelist start): whether this image's `ai.nexttime.runtime-contract`
     *  label is the one worker-supervisor requires (`GET /images` `runtimeContract`). `false`: an
     *  image built before the runtime's current mount layout — worker-supervisor refuses to start
     *  any container from it (409 `runtime_image_incompatible`), so `set_active_runtime_image` /
     *  `rollback_runtime_image` refuse it too and the console marks it and disables "设为活动".
     *  `null` when worker-supervisor did not say what it requires (an older one): unknown, never
     *  guessed. */
    runtimeCompatible: z.boolean().nullable(),
  })
  .strict();
export type RuntimeImageWire = z.infer<typeof RuntimeImageWireSchema>;

/** One resident entry container, as `runtime_inventory` lists it. `needsRebuild` (E2 "待重建") is
 *  derived, never stored: `true` only when both this container's own resolved image id and the
 *  active image's own resolved id are known and differ — an unresolvable comparison (the active
 *  image missing from `list_runtime_images`, or the container not currently running) is `false`,
 *  never a guessed `true` (E2: no stored draining/rebuild state, and a false positive here would
 *  be far worse than a false negative — the acceleration capability, `roll_entry_containers`,
 *  reads this same field). */
export const ResidentContainerWireSchema = z
  .object({
    principalId: z.string(),
    workspaceId: z.string(),
    containerId: z.string(),
    running: z.boolean(),
    status: z.string(),
    /** The image reference (tag/digest string) this container was last (re)created with — what
     *  worker-supervisor was asked to spawn, not necessarily the currently active setting. */
    image: z.string().nullable(),
    /** This container's own resolved image id (`docker inspect`'s `Image` field) — `null` when
     *  not running (Docker releases it) or never observed. */
    imageId: z.string().nullable(),
    startedAt: z.string().nullable(),
    lastTouchedAt: z.string().nullable(),
    needsRebuild: z.boolean(),
  })
  .strict();
export type ResidentContainerWire = z.infer<typeof ResidentContainerWireSchema>;

export const RuntimeInventoryWireSchema = z
  .object({
    /** The image reference `task/spawn` and `startTurn` currently request — the platform setting
     *  when set (`"setting"`), else worker-supervisor's own reported `WORKER_IMAGE` default
     *  (`"env_default"` — read live from worker-supervisor, never a kernel-side guess). `null`
     *  with `activeImageSource: "unknown"` only when the setting is unset *and* worker-supervisor
     *  could not be reached to report its own default — never guessed. */
    activeImage: z.string().nullable(),
    activeImageSource: z.enum(['setting', 'env_default', 'unknown']),
    /** The active image's own inventory entry, when it could be resolved (found in
     *  `list_runtime_images`) — `null` when the active image carries no platform label or is not
     *  known to worker-supervisor, in which case every `residentContainers[].needsRebuild` is
     *  `false` (unresolvable, never guessed). */
    activeImageInfo: RuntimeImageWireSchema.nullable(),
    images: z.array(RuntimeImageWireSchema),
    residentContainers: z.array(ResidentContainerWireSchema),
    checkedAt: z.string(),
  })
  .strict();
export type RuntimeInventoryWire = z.infer<typeof RuntimeInventoryWireSchema>;

/** `roll_entry_containers` (E2 "加速项"): stops entry containers that both need rebuild (digest
 *  mismatch) and have no in-flight Turn (the kernel's own `activities` bookkeeping,
 *  `kind='agent_turn' and status='running'`) — never a forced stop of a busy container, never a
 *  "draining"/reject-new-Turn state. */
export const RollEntryContainerActionWireSchema = z.enum([
  'stopped',
  'skipped_in_flight',
  'skipped_up_to_date',
  'skipped_not_found',
]);
export type RollEntryContainerActionWire = z.infer<typeof RollEntryContainerActionWireSchema>;

export const RollEntryContainerOutcomeWireSchema = z
  .object({
    principalId: z.string(),
    workspaceId: z.string(),
    action: RollEntryContainerActionWireSchema,
  })
  .strict();
export type RollEntryContainerOutcomeWire = z.infer<typeof RollEntryContainerOutcomeWireSchema>;

export const RollEntryContainersResultWireSchema = z
  .object({
    outcomes: z.array(RollEntryContainerOutcomeWireSchema),
    stoppedCount: z.number().int().nonnegative(),
  })
  .strict();
export type RollEntryContainersResultWire = z.infer<typeof RollEntryContainersResultWireSchema>;

/** `pi_drift` (E3): whether the pinned `pi.version` (repo source of truth) and the active
 *  runtime image's own baked-in pi version agree. `pinnedPiVersion` comes from a CI-produced
 *  static JSON file (never a live npm/GitHub lookup — E3 "不出网"); `null` when that file does not
 *  exist yet in this deployment, in which case `status` is always `unknown` — this repo's current
 *  `pi-drift.yml` checks pi@latest test compatibility, it does not yet emit this comparison file
 *  (documented assumption, see the PR body). `activeImagePiVersion`/`platformExtensionVersion` are
 *  read live off the active runtime image's own labels (`list_runtime_images`), which is not a
 *  network call — the image already lives on this host. */
export const PiDriftStatusWireSchema = z.enum(['consistent', 'drifted', 'unknown']);
export type PiDriftStatusWire = z.infer<typeof PiDriftStatusWireSchema>;

export const PiDriftWireSchema = z
  .object({
    status: PiDriftStatusWireSchema,
    pinnedPiVersion: z.string().nullable(),
    activeImagePiVersion: z.string().nullable(),
    platformExtensionVersion: z.string().nullable(),
    detail: z.string(),
    /** The CI file's own timestamp, when available. */
    checkedAt: z.string().nullable(),
  })
  .strict();
export type PiDriftWire = z.infer<typeof PiDriftWireSchema>;

/**
 * `platform_updates` (S10 U1, docs/s10-evolution-plan-2026-10-04.md §4.2): what is newer than this
 * deployment, read from the ReleaseChannel record (`release-channel.ts`) the host's `update-feed`
 * service downloads — the kernel itself never goes online (E3).
 *
 * `feedFreshness` is about the downloaded file: `fresh` / `stale` by the file's modification time
 * (the last successful download; `update-feed` never overwrites the file on a failed one) against
 * `maxAgeHours`; `missing` when there is no file yet; `invalid` when the file is too large or does
 * not match the schema — then nothing from it is used and `platformUpdate` is null. A `stale` file
 * is still used: old version information is still information, and the console says how old.
 */
export const PlatformUpdateFeedStatusWireSchema = z.enum(['fresh', 'stale', 'missing', 'invalid']);
export type PlatformUpdateFeedStatusWire = z.infer<typeof PlatformUpdateFeedStatusWireSchema>;

/** Why a `stale` record is stale — the kernel checks the download first:
 *  - `download`: no successful download for `maxAgeHours` (the host cannot reach GitHub, or the
 *    update-feed service is down);
 *  - `ci`: downloads are recent but CI stopped rewriting the record for
 *    `UPDATE_FEED_GENERATED_MAX_AGE_HOURS` (the nightly pi drift / release channel workflows).
 *  null for every status but `stale`. */
export const PlatformUpdateFeedStaleCauseWireSchema = z.enum(['download', 'ci']);
export type PlatformUpdateFeedStaleCauseWire = z.infer<
  typeof PlatformUpdateFeedStaleCauseWireSchema
>;

export const PlatformUpdateFeedWireSchema = z
  .object({
    status: PlatformUpdateFeedStatusWireSchema,
    staleCause: PlatformUpdateFeedStaleCauseWireSchema.nullable(),
    /** The file's modification time — when `update-feed` last downloaded it. */
    fetchedAt: z.string().nullable(),
    /** The record's own `generatedAt` — when CI last wrote it. */
    generatedAt: z.string().nullable(),
    maxAgeHours: z.number().int().positive(),
    /** Kernel-authored English for operators: the reason, or the age. */
    detail: z.string(),
  })
  .strict();
export type PlatformUpdateFeedWire = z.infer<typeof PlatformUpdateFeedWireSchema>;

/**
 * `platformUpdate`: the releases newer than the one this kernel reports. `currentVersion` is null
 * for a build whose `KERNEL_VERSION` is not a release tag (`dev`, a hand build) — then `available`
 * is false and `newerReleases` empty, because "newer" cannot be decided. `migrations` / `breaking`
 * span every newer release (what applying `latestVersion` crosses), `prefetchCommands` are what a
 * maintainer runs on the host before the maintenance window (take the target tag's own
 * `apply-release.sh` out of the tag, pre-pull and verify its images; empty when nothing is newer),
 * `applyCommand` is the one command run in the window (decisions 2 and 3: no in-console upgrade;
 * release.md §3), and `rollbackVersion` is the release to go back to — the one running now.
 */
export const PlatformUpdateWireSchema = z
  .object({
    currentVersion: PlatformReleaseVersionSchema.nullable(),
    latestVersion: PlatformReleaseVersionSchema.nullable(),
    available: z.boolean(),
    /** Newest first. */
    newerReleases: z.array(ReleaseChannelReleaseSchema),
    migrations: z.array(MigrationRefSchema),
    /** This version is older than the release the record's window starts from (the oldest listed
     *  release's `previousVersion`; the record carries the newest 20), so `migrations` misses the
     *  ones added before that window — `apply-release.sh` still runs all of them; the reminder
     *  must say the list is partial. False when this version is that window base itself: the
     *  oldest listed release's migrations are exactly what it adds over it. A record without
     *  `previousVersion` (written before the field) bounds the window by the oldest listed
     *  release instead. */
    migrationsIncomplete: z.boolean(),
    breaking: z.boolean(),
    notesUrl: ReleaseChannelUrlSchema.nullable(),
    prefetchCommands: z.array(z.string()),
    applyCommand: z.string().nullable(),
    rollbackVersion: PlatformReleaseVersionSchema.nullable(),
  })
  .strict();
export type PlatformUpdateWire = z.infer<typeof PlatformUpdateWireSchema>;

/**
 * `piUpdate.state` — the three reminders of plan §4.2 ⑤ plus the two quiet states:
 * - `up_to_date`: upstream pi is not newer than the pi this release bundles;
 * - `pending_release`: upstream is newer, the SDK suite passed, no platform release bundles it yet
 *   (①, "兼容性初查通过，等待平台发版");
 * - `incompatible`: upstream is newer and the SDK suite failed (②, "暂不可升");
 * - `released`: a platform release newer than this one bundles it — the reminder is the platform
 *   update (③), this state only says where the new pi comes from;
 * - `unknown`: no usable record, or no pi version in this kernel build.
 */
export const PiUpdateStateWireSchema = z.enum([
  'up_to_date',
  'pending_release',
  'incompatible',
  'released',
  'unknown',
]);
export type PiUpdateStateWire = z.infer<typeof PiUpdateStateWireSchema>;

export const PiUpdateWireSchema = z
  .object({
    state: PiUpdateStateWireSchema,
    /** The pi this release bundles (this kernel build's `pi.version`, as `pi_drift` reads it). */
    bundledVersion: z.string().nullable(),
    /** The pi in the active runtime image (its `ai.nexttime.pi-version` label), when readable. */
    activeImageVersion: z.string().nullable(),
    upstreamLatest: PiReleaseVersionSchema.nullable(),
    sdkSuite: PiSdkSuiteResultSchema.nullable(),
    failureSummary: z.string().nullable(),
    bundledIn: PlatformReleaseVersionSchema.nullable(),
    checkedAt: z.string().nullable(),
    runUrl: ReleaseChannelUrlSchema.nullable(),
  })
  .strict();
export type PiUpdateWire = z.infer<typeof PiUpdateWireSchema>;

export const PlatformUpdatesWireSchema = z
  .object({
    /** null when the record is `missing` or `invalid`. */
    platformUpdate: PlatformUpdateWireSchema.nullable(),
    piUpdate: PiUpdateWireSchema,
    feedFreshness: PlatformUpdateFeedWireSchema,
    checkedAt: z.string(),
  })
  .strict();
export type PlatformUpdatesWire = z.infer<typeof PlatformUpdatesWireSchema>;

/** `platform_status` (E4): service health probes kernel actually performs (never a stand-in for
 *  the workspace-scoped `list_gate_instances` health, which is reused verbatim here), a 30-day
 *  cross-workspace `llm_usage` rollup, and the most recent platform audit rows.
 *
 *  `backup` (review 2026-10-02 D-28, replacing the old `{configured: false}` placeholder): the
 *  nightly backup's freshness, read from the `backup` service's `last-success` marker (mounted
 *  read-only into the kernel). `fresh` / `stale` use the same 26 h limit as
 *  `scripts/check-backup-freshness.sh`; `unknown` when the marker is missing, unreadable or
 *  unparseable — `lastSuccessAt` and `stale` are then `null`. `detail` is kernel-authored prose
 *  for operators (the reason, or the age). */
export const PlatformBackupStatusWireSchema = z.enum(['fresh', 'stale', 'unknown']);
export type PlatformBackupStatusWire = z.infer<typeof PlatformBackupStatusWireSchema>;

export const PlatformStatusBackupWireSchema = z
  .object({
    status: PlatformBackupStatusWireSchema,
    lastSuccessAt: z.string().nullable(),
    stale: z.boolean().nullable(),
    maxAgeHours: z.number().int().positive(),
    detail: z.string(),
  })
  .strict();
export type PlatformStatusBackupWire = z.infer<typeof PlatformStatusBackupWireSchema>;

export const PlatformStatusLlmUsageWireSchema = z
  .object({
    windowDays: z.literal(30),
    totalCostUsd: z.number().nullable(),
    totalInputTokens: z.number().nonnegative(),
    totalOutputTokens: z.number().nonnegative(),
    callCount: z.number().int().nonnegative(),
  })
  .strict();
export type PlatformStatusLlmUsageWire = z.infer<typeof PlatformStatusLlmUsageWireSchema>;

/**
 * C-005 (AT4a; docs/attachment-parser-design-2026-12-11.md §7.6): attachments still being read
 * (`processing`) in every workspace, as the attachment processor's last look found them — it looks
 * when the kernel starts and every minute after, to take up any that wait. A
 * count and a time, nothing about any one file: `processing` how many, `oldestCreatedAt` when the
 * one waiting longest was uploaded (`null` exactly when none waits), `observedAt` when it looked.
 * One that stays, or a count that does not fall, says reading is stuck (its parser down, or a
 * kind of file that keeps bringing it down).
 */
export const PlatformStatusAttachmentProcessingWireSchema = z
  .object({
    processing: z.number().int().nonnegative(),
    oldestCreatedAt: z.string().nullable(),
    observedAt: z.string(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.oldestCreatedAt === null) !== (value.processing === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['oldestCreatedAt'],
        message: 'an oldest exactly when one waits',
      });
    }
  });
export type PlatformStatusAttachmentProcessingWire = z.infer<
  typeof PlatformStatusAttachmentProcessingWireSchema
>;

export const PlatformStatusWireSchema = z
  .object({
    /** Each service the kernel probes. `attachment-parser` (AT4c, design 7.6) is listed only when
     *  a parser is configured, as the kernel's last probe of it (every 30 seconds; `unknown`
     *  before the first): `down` means documents, tables and PDFs are still taken and wait
     *  unread. */
    health: z.array(ServiceHealthWireSchema),
    backup: PlatformStatusBackupWireSchema,
    llmUsage30d: PlatformStatusLlmUsageWireSchema,
    /** Same meaning as `PlatformOverviewWire.recentAudit`: changes only, no reads. */
    recentAudit: z.array(PlatformAuditRecordWireSchema),
    /** `null` before the processor first looked, or in a kernel that runs none. */
    attachmentProcessing: PlatformStatusAttachmentProcessingWireSchema.nullable(),
    checkedAt: z.string(),
  })
  .strict();
export type PlatformStatusWire = z.infer<typeof PlatformStatusWireSchema>;

/**
 * `platform_draft_residue` (S8 W4-C, journey ⑤ 清理验收残留; leftover 82's own draft lifecycle):
 * a cross-workspace **count** of `worker_definitions` / `skills` / `procedures` rows still
 * `status = 'draft'` — never their content or proposer, which I16 keeps visible only to the
 * proposer themselves (a platform admin reading this capability is not the proposer). Counting is
 * the one thing that does not need to be — the periodic `expireDraftsOnce` sweep already deletes
 * anything past `expiryThresholdDays` on its own; this capability exists only so a human can see
 * that queue exists at all before it empties itself, per journey ⑤'s own "预览，不是直接删除" step
 * (there is deliberately no admin-triggered bulk-delete here — a draft's own proposer already has
 * `discard_draft`, and the periodic sweep is the platform-wide backstop).
 */
export const PlatformDraftResidueWireSchema = z
  .object({
    workerDefinitions: z.number().int().nonnegative(),
    skills: z.number().int().nonnegative(),
    procedures: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    /** `DRAFT_EXPIRY_DAYS` (env), or `DEFAULT_DRAFT_EXPIRY_DAYS` when unset — `0` means the
     *  periodic sweep is disabled and every draft counted above simply waits for `discard_draft`. */
    expiryThresholdDays: z.number().int().nonnegative(),
    checkedAt: z.string(),
  })
  .strict();
export type PlatformDraftResidueWire = z.infer<typeof PlatformDraftResidueWireSchema>;

// -------------------------------------------------------------------------------------------
// P-B2b (docs/platform-admin-design.md §6.4 模块; docs/development-tasks.md §5d S7-D 决定 D1–D4):
// modules — packs with one ontology component (`packs/`, `application/platform/modules.ts`) —
// as both the platform plane (`list_modules`: every module this deployment ships, aggregated across
// workspaces) and the workspace plane (`list_workspace_modules`/`install_module`/`upgrade_module`:
// one workspace's own install state) see them.
// -------------------------------------------------------------------------------------------

/** One version of a module family, as its pack version declares it (`packs/<name>/<version>/
 *  pack.yaml`) — no digest on the wire (D2: digests are never persisted or exposed here, only
 *  compared server-side at call time). */
export const ModuleVersionWireSchema = z
  .object({
    version: z.number().int().positive(),
    /** The domain pack file (`ontology/<file>`) this version's `OntologyDefinition` lives in. */
    file: z.string(),
    notes: z.string(),
    /** True when upgrading *to* this version needs `confirm: true` (D3). Version 1 is never
     *  breaking. */
    breaking: z.boolean(),
  })
  .strict();
export type ModuleVersionWire = z.infer<typeof ModuleVersionWireSchema>;

/** `list_modules` (`scope:'platform'`): one module family, its full version list, and how many
 *  workspaces have it installed / are behind the latest version. */
export const ModuleWireSchema = z
  .object({
    name: z.string(),
    /** Ascending by `version`, 1-based, dense. */
    versions: z.array(ModuleVersionWireSchema),
    installedWorkspaceCount: z.number().int().nonnegative(),
    /** Of `installedWorkspaceCount`, how many sit below `versions`' latest `version` number. */
    newerAvailableCount: z.number().int().nonnegative(),
  })
  .strict();
export type ModuleWire = z.infer<typeof ModuleWireSchema>;

/** D2: `up_to_date` — the installed definition's digest matches the latest version's;
 *  `outdated` — matches an older version's; `customized` — matches no version's at all
 *  (the family's id was reached some other way than `install_module`/`upgrade_module`, e.g. a
 *  hand-crafted `propose_ontology_change`); `not_installed` — no published row for this family yet. */
export const ModuleInstallStatusWireSchema = z.enum([
  'not_installed',
  'up_to_date',
  'outdated',
  'customized',
]);
export type ModuleInstallStatusWire = z.infer<typeof ModuleInstallStatusWireSchema>;

/** `list_workspace_modules` / the result of `install_module` / `upgrade_module`: one module
 *  family's state in the calling workspace. */
export const WorkspaceModuleWireSchema = z
  .object({
    name: z.string(),
    versions: z.array(ModuleVersionWireSchema),
    latestVersion: z.number().int().positive(),
    /** The pack version matching the installed definition's digest (D2) — `null` for
     *  `not_installed` *and* for `customized` (a digest matching no version has no meaningful
     *  version to report). Never the raw internal publish-count `ontology_
     *  versions.version` row number, which is a different counter — see `application/platform/
     *  modules.ts`'s own module doc comment. */
    installedVersion: z.number().int().positive().nullable(),
    status: ModuleInstallStatusWireSchema,
    /** S11 P1-B: which change installed the family's current version — the segment to look at or
     *  roll back (`get_change_segment`), or `provenance_unknown` for one installed before the
     *  ChangePlan core recorded changes or published outside it. */
    provenance: ChangeProvenanceWireSchema,
  })
  .strict();
export type WorkspaceModuleWire = z.infer<typeof WorkspaceModuleWireSchema>;
