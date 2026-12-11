import {
  ATTACHMENT_LIMITS_DEFAULT,
  ATTACHMENT_RETENTION_DEFAULT_DAYS,
  type AttachmentLimits,
  type GoalBudget,
  type PlatformSettingsWire,
  TRIGGER_ACTIVE_LIMIT_DEFAULT,
  TRIGGER_MIN_INTERVAL_DEFAULT_MINUTES,
  TRIGGER_PROMPT_BUDGET_DEFAULT,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { envAdminLogins } from '../identity/users.js';

/**
 * application/platform/settings: the platform settings document (docs/platform-admin-design.md
 * §6.6; migration 0021 `platform_settings`). One JSONB row; compiled-in defaults are projected
 * for every key the row does not carry, so a fresh deployment reads sensible values before an
 * administrator has ever saved anything. Every write bumps `version` and copies the previous
 * document into `platform_settings_history` (rollback material — not exposed as a capability in
 * P-A1). `envAdmins` is not stored: it mirrors `NEXTTIME_PLATFORM_ADMINS` at read time.
 */

export interface PlatformSettings {
  readonly siteName: string;
  readonly announcement: string;
  readonly instanceInstructions: string;
  readonly defaultWorkspaceId: string | null;
  /** S7-E (P-D 剩余 E5): new workspaces' entry model when `create_workspace` omits one, and the
   *  bootstrap default workspace's (`default-workspace.ts`). Set only via
   *  `set_platform_default_model`, never through `updatePlatformSettings`'s generic patch — same
   *  treatment as `activeRuntimeImage` below. */
  readonly defaultEntryModel: string | null;
  readonly defaultDailyCallLimit: number | null;
  readonly defaultMonthlyTokenBudget: number | null;
  readonly defaultPlatformRole: 'admin' | 'user';
  readonly passwordMinLength: number;
  /** S7-E (P-C §6.5 决定 E1): the active runtime image `task/spawn` and `startTurn` request —
   *  `null` = worker-supervisor's own `WORKER_IMAGE` env default applies (`application/platform/
   *  runtime.ts`'s `resolveActiveRuntimeImage`). Set only via `set_active_runtime_image` /
   *  `rollback_runtime_image`, never through `update_platform_settings`'s generic patch. */
  readonly activeRuntimeImage: string | null;
  /** P-B2b (`set_default_modules`, design §6.4 "默认模块"): module family names `create_workspace`
   *  installs into every new workspace (§5d S7-D 决定 D4). `[]` = none. */
  readonly defaultModules: readonly string[];
  /** C-006 (TR2): scheduled tasks on or off for the whole platform, the shortest interval between
   *  two times of a schedule, and how many active Triggers one person may have
   *  (`PlatformSettingsWire`). Off until an administrator turns them on (design §6 item 4: a new
   *  capability is off until both halves are merged and accepted on the host). */
  readonly triggersEnabled: boolean;
  readonly triggerMinIntervalMinutes: number;
  readonly triggerActiveLimitPerPerson: number;
  /** C-006 TR3b: a `prompt` Trigger's budget for each run — what one gets when it names none, and
   *  the most it may name, field by field (`application/trigger/service.ts`). */
  readonly triggerPromptBudget: GoalBudget;
  /** C-005 (AT0): chat attachments on or off for the whole platform (off unless turned on). While
   *  off, no file is uploaded; attachments already stored stay readable, sendable and removable. */
  readonly attachmentsEnabled: boolean;
  /** C-005 (AT3, design D1): images on or off apart from the other attachments (off unless turned
   *  on, and off while `attachmentsEnabled` is): an image has no text to screen until AT5. */
  readonly attachmentImagesEnabled: boolean;
  /** C-005 (AT4a, docs/attachment-parser-design-2026-12-11.md D-P5): documents, tables and PDFs on
   *  or off together, apart from the other attachments (off unless turned on, and off while
   *  `attachmentsEnabled` is). Kept and shown now; the platform reads the three from AT4c, and
   *  only then does it decide anything. */
  readonly attachmentDocumentsEnabled: boolean;
  /** C-005 (AT0): what an upload and a message are held to (`AttachmentLimits`), and how many days
   *  a Chat's attachments outlive its archiving before they expire. Saved whole — a client reads
   *  them with `get_attachment_limits`. */
  readonly attachmentLimits: AttachmentLimits;
  readonly attachmentRetentionDaysAfterArchive: number;
}

export const DEFAULT_PLATFORM_SETTINGS: PlatformSettings = {
  siteName: 'NextTime AI',
  announcement: '',
  instanceInstructions: '',
  defaultWorkspaceId: null,
  defaultEntryModel: null,
  defaultDailyCallLimit: 100,
  defaultMonthlyTokenBudget: null,
  defaultPlatformRole: 'user',
  passwordMinLength: 8,
  activeRuntimeImage: null,
  defaultModules: [],
  triggersEnabled: false,
  triggerMinIntervalMinutes: TRIGGER_MIN_INTERVAL_DEFAULT_MINUTES,
  triggerActiveLimitPerPerson: TRIGGER_ACTIVE_LIMIT_DEFAULT,
  triggerPromptBudget: TRIGGER_PROMPT_BUDGET_DEFAULT,
  attachmentsEnabled: false,
  attachmentImagesEnabled: false,
  attachmentDocumentsEnabled: false,
  attachmentLimits: ATTACHMENT_LIMITS_DEFAULT,
  attachmentRetentionDaysAfterArchive: ATTACHMENT_RETENTION_DEFAULT_DAYS,
};

export interface PlatformSettingsRow {
  readonly settings: PlatformSettings;
  readonly version: number;
  readonly updatedAt: Date | null;
}

interface DbRow {
  settings: Record<string, unknown>;
  version: number;
  updated_at: Date | null;
}

// `envAdminLogins` lives in the identity module (users.ts) so `mapUser` can apply it; re-exported
// here for the settings wire (`envAdmins`).
export { envAdminLogins } from '../identity/users.js';

function project(raw: Record<string, unknown>): PlatformSettings {
  const pick = <K extends keyof PlatformSettings>(key: K): PlatformSettings[K] => {
    const value = raw[key];
    return (value === undefined ? DEFAULT_PLATFORM_SETTINGS[key] : value) as PlatformSettings[K];
  };
  return {
    siteName: pick('siteName'),
    announcement: pick('announcement'),
    instanceInstructions: pick('instanceInstructions'),
    defaultWorkspaceId: pick('defaultWorkspaceId'),
    defaultEntryModel: pick('defaultEntryModel'),
    defaultDailyCallLimit: pick('defaultDailyCallLimit'),
    defaultMonthlyTokenBudget: pick('defaultMonthlyTokenBudget'),
    defaultPlatformRole: pick('defaultPlatformRole'),
    passwordMinLength: pick('passwordMinLength'),
    activeRuntimeImage: pick('activeRuntimeImage'),
    defaultModules: pick('defaultModules'),
    triggersEnabled: pick('triggersEnabled'),
    triggerMinIntervalMinutes: pick('triggerMinIntervalMinutes'),
    triggerActiveLimitPerPerson: pick('triggerActiveLimitPerPerson'),
    triggerPromptBudget: pick('triggerPromptBudget'),
    attachmentsEnabled: pick('attachmentsEnabled'),
    attachmentImagesEnabled: pick('attachmentImagesEnabled'),
    attachmentDocumentsEnabled: pick('attachmentDocumentsEnabled'),
    attachmentLimits: pick('attachmentLimits'),
    attachmentRetentionDaysAfterArchive: pick('attachmentRetentionDaysAfterArchive'),
  };
}

/** Reads the settings row on any client that may see `platform_settings` (a platform
 *  transaction, or the identity module's admin client at startup). */
export async function readPlatformSettings(client: PoolClient): Promise<PlatformSettingsRow> {
  const result = await client.query<DbRow>(
    'select settings, version, updated_at from platform_settings where singleton',
  );
  const row = result.rows[0];
  if (!row) return { settings: DEFAULT_PLATFORM_SETTINGS, version: 0, updatedAt: null };
  return { settings: project(row.settings), version: row.version, updatedAt: row.updated_at };
}

/** Partial update: merges `patch` over the stored document, archives the previous version. */
export async function updatePlatformSettings(
  client: PoolClient,
  patch: Partial<PlatformSettings>,
  updatedBy: string | null,
): Promise<PlatformSettingsRow> {
  const current = await client.query<DbRow>(
    'select settings, version, updated_at from platform_settings where singleton for update',
  );
  const row = current.rows[0];
  if (!row) throw new Error('platform_settings row missing (migration 0021 not applied)');
  if (row.version > 0) {
    await client.query(
      `insert into platform_settings_history (version, settings, updated_at, updated_by)
       values ($1, $2::jsonb, coalesce($3, now()), $4)
       on conflict (version) do nothing`,
      [row.version, JSON.stringify(row.settings), row.updated_at, updatedBy],
    );
  }
  const merged: Record<string, unknown> = { ...row.settings };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value;
  }
  const updated = await client.query<DbRow>(
    `update platform_settings
        set settings = $1::jsonb, version = version + 1, updated_at = now(), updated_by = $2
      where singleton
      returning settings, version, updated_at`,
    [JSON.stringify(merged), updatedBy],
  );
  const next = updated.rows[0];
  if (!next) throw new Error('platform_settings update returned no row');
  return { settings: project(next.settings), version: next.version, updatedAt: next.updated_at };
}

export function toWirePlatformSettings(
  row: PlatformSettingsRow,
  env: NodeJS.ProcessEnv = process.env,
): PlatformSettingsWire {
  return {
    ...row.settings,
    defaultModules: [...row.settings.defaultModules],
    triggerPromptBudget: { ...row.settings.triggerPromptBudget },
    attachmentLimits: { ...row.settings.attachmentLimits },
    envAdmins: [...envAdminLogins(env)],
    version: row.version,
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}
