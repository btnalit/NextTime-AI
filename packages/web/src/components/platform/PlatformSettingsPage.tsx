import {
  ATTACHMENT_RETENTION_MAX_DAYS,
  type GoalBudget,
  type PlatformRoleWire,
  type PlatformSettingsWire,
  type PlatformWorkspaceWire,
  TRIGGER_ACTIVE_LIMIT_CEILING,
  TRIGGER_MIN_INTERVAL_FLOOR_MINUTES,
} from '@nexttime/shared';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  invalidateCapability,
  useCapability,
  useCapabilityList,
} from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { platformRoleLabel } from '../../lib/labels.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import { PageHeader } from '../kit/page-header.js';
import { FormCard, FormCardSection } from '../kit/section.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Button } from '../ui/Button.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { Field, Input, Select, Textarea } from '../ui/Field.js';
import { Icon } from '../ui/Icon.js';
import { Notice } from '../ui/Notice.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { PlatformError } from './PlatformError.js';

export interface PlatformSettingsPageProps {
  readonly http: CapabilityCaller;
}

/**
 * components/platform/PlatformSettingsPage: 平台设置 Platform settings (`/platform/settings`,
 * design doc §6.6) — `get_platform_settings` / `update_platform_settings`. Only the "软策略"
 * half is here on purpose: auth configuration, internal-plane tokens and the image allow-list stay
 * in env so a hijacked administrator session cannot widen its own reach (§6.6's own reasoning).
 * `envAdmins` mirrors `NEXTTIME_PLATFORM_ADMINS` and is read-only — it is shown so the users page's
 * "cannot be disabled or demoted" refusals have a visible cause.
 *
 * C-006 (TR2b): 定时任务 is the platform switch for scheduled tasks and its two limits — off unless an
 * administrator turns it on; the kernel reads it before a Trigger is made active and at every
 * tick (`docs/console-backend-followup-design-2026-12-03.md` 5.8 「平台开关」, 5.13).
 *
 * C-005: 对话附件 is the platform switch for chat attachments and how long a file outlives the
 * archiving of its chat (4.12 「平台开关」). The limits on each upload and message stay at their
 * defaults here: they are set through `update_platform_settings`, and the image ones only mean
 * something once images are read (AT3).
 *
 * The save is a **partial** update: only the fields the reader actually changed are sent, so two
 * administrators editing different fields do not overwrite each other (`update_platform_settings`
 * leaves omitted fields untouched and bumps `version`). The form is re-seeded by remounting it on
 * the new `version` rather than by syncing state in an effect.
 */
export function PlatformSettingsPage({ http }: PlatformSettingsPageProps) {
  const t = useT();
  const settings = useCapability<PlatformSettingsWire>(http, 'get_platform_settings');
  const [savedVersion, setSavedVersion] = useState<number | null>(null);

  return (
    <div className="page">
      <PageHeader
        breadcrumb={breadcrumbFor('platformSettings', t)}
        title={t('平台设置', 'Platform settings')}
        description={t(
          '站点名、公告、默认值、定时任务、对话附件，以及这个平台的密码策略。',
          'Site name, announcement, defaults, scheduled tasks, chat files, and password policy for this platform.',
        )}
      />

      {settings.state.status === 'loading' ? (
        <SkeletonRows
          count={5}
          label={t('正在加载平台设置…', 'Loading platform settings')}
          testId="platform-settings-loading"
        />
      ) : settings.state.status === 'error' ? (
        <ErrorBanner
          error={settings.state.error}
          title={t('无法加载平台设置', 'Could not load the platform settings')}
          onRetry={() => void settings.reload()}
          testId="platform-settings-error"
        />
      ) : (
        <PlatformSettingsForm
          key={settings.state.data.version}
          http={http}
          initial={settings.state.data}
          justSaved={savedVersion === settings.state.data.version}
          onSaved={(next) => {
            invalidateCapability(http, 'get_platform_settings');
            settings.mutate(() => next);
            setSavedVersion(next.version);
          }}
        />
      )}
    </div>
  );
}

/** The editable half of `PlatformSettingsWire` — `envAdmins`, `version` and `updatedAt` are
 *  read-only projections and never part of a patch. */
type EditableKey =
  | 'siteName'
  | 'announcement'
  | 'instanceInstructions'
  | 'defaultWorkspaceId'
  | 'defaultDailyCallLimit'
  | 'defaultMonthlyTokenBudget'
  | 'defaultPlatformRole'
  | 'passwordMinLength'
  | 'triggerMinIntervalMinutes'
  | 'triggerActiveLimitPerPerson'
  | 'promptMaxTokens'
  | 'promptMaxSteps'
  | 'promptMaxRevisions'
  | 'promptMaxWallClockMinutes'
  | 'attachmentRetentionDays';

/** Every field is edited as a string; `''` means "not set" for the nullable ones. The booleans,
 *  `triggersEnabled`, `attachmentsEnabled`, `attachmentImagesEnabled` and
 *  `attachmentDocumentsEnabled`, are their own state in the form. */
type FormValues = Readonly<Record<EditableKey, string>>;

function toFormValues(settings: PlatformSettingsWire): FormValues {
  return {
    siteName: settings.siteName,
    announcement: settings.announcement,
    instanceInstructions: settings.instanceInstructions,
    defaultWorkspaceId: settings.defaultWorkspaceId ?? '',
    defaultDailyCallLimit:
      settings.defaultDailyCallLimit === null ? '' : String(settings.defaultDailyCallLimit),
    defaultMonthlyTokenBudget:
      settings.defaultMonthlyTokenBudget === null ? '' : String(settings.defaultMonthlyTokenBudget),
    defaultPlatformRole: settings.defaultPlatformRole,
    passwordMinLength: String(settings.passwordMinLength),
    triggerMinIntervalMinutes: String(settings.triggerMinIntervalMinutes),
    triggerActiveLimitPerPerson: String(settings.triggerActiveLimitPerPerson),
    promptMaxTokens: String(settings.triggerPromptBudget.maxTokens),
    promptMaxSteps: String(settings.triggerPromptBudget.maxSteps),
    promptMaxRevisions: String(settings.triggerPromptBudget.maxRevisions),
    promptMaxWallClockMinutes: String(
      Number((settings.triggerPromptBudget.maxWallClockSeconds / 60).toFixed(2)),
    ),
    attachmentRetentionDays: String(settings.attachmentRetentionDaysAfterArchive),
  };
}

/** TR3b: the platform's budget for a sentence's scheduled task as the four fields hold it — whole
 *  numbers (tokens and step attempts from 1, revisions from 0) and minutes above 0 — or `null`. */
function promptBudgetOf(values: FormValues): GoalBudget | null {
  const whole = (raw: string, min: number) => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    return Number.isSafeInteger(value) && value >= min ? value : null;
  };
  const maxTokens = whole(values.promptMaxTokens, 1);
  const maxSteps = whole(values.promptMaxSteps, 1);
  const maxRevisions = whole(values.promptMaxRevisions, 0);
  const minutesText = values.promptMaxWallClockMinutes.trim();
  const minutes = Number(minutesText);
  const maxWallClockSeconds =
    minutesText !== '' && Number.isFinite(minutes) && minutes > 0
      ? Math.max(1, Math.round(minutes * 60))
      : null;
  return maxTokens !== null &&
    maxSteps !== null &&
    maxRevisions !== null &&
    maxWallClockSeconds !== null
    ? { maxTokens, maxSteps, maxRevisions, maxWallClockSeconds }
    : null;
}

function sameBudget(a: GoalBudget, b: GoalBudget): boolean {
  return (
    a.maxTokens === b.maxTokens &&
    a.maxSteps === b.maxSteps &&
    a.maxRevisions === b.maxRevisions &&
    a.maxWallClockSeconds === b.maxWallClockSeconds
  );
}

/** The two scheduled-task limits' bounds — `update_platform_settings`' own (`capabilities.ts`). */
const TRIGGER_INTERVAL_MAX_MINUTES = 1440;
const TRIGGER_ACTIVE_LIMIT_FLOOR = 1;
const ATTACHMENT_RETENTION_MIN_DAYS = 1;

/** Every workspace, whatever its status — a currently-set (possibly disabled) default is still
 *  shown by name. Module-level so the params object is stable across renders. */
const ALL_WORKSPACES = {} as const;

/** `''` → `null` (clear the setting), anything else → the trimmed string. */
function nullableText(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/** `''` → `null`, a non-negative integer → that number, anything else → `undefined` (invalid). */
function nullableCount(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0) return undefined;
  return value;
}

/** An integer within `[min, max]` → that number, anything else (empty included) → `undefined`. */
function boundedCount(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) return undefined;
  return value;
}

function PlatformSettingsForm({
  http,
  initial,
  justSaved,
  onSaved,
}: {
  readonly http: CapabilityCaller;
  readonly initial: PlatformSettingsWire;
  /** This form took the place of the one just saved: it says so by 保存, and takes the focus. */
  readonly justSaved: boolean;
  readonly onSaved: (next: PlatformSettingsWire) => void;
}) {
  const t = useT();
  const [values, setValues] = useState<FormValues>(() => toFormValues(initial));
  const [triggersEnabled, setTriggersEnabled] = useState(initial.triggersEnabled);
  const [attachmentsEnabled, setAttachmentsEnabled] = useState(initial.attachmentsEnabled);
  const [attachmentImagesEnabled, setAttachmentImagesEnabled] = useState(
    initial.attachmentImagesEnabled,
  );
  const [attachmentDocumentsEnabled, setAttachmentDocumentsEnabled] = useState(
    initial.attachmentDocumentsEnabled,
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [nothingToSave, setNothingToSave] = useState(false);
  const [showSaved, setShowSaved] = useState(justSaved);
  const savedNote = useRef<HTMLParagraphElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const focusSavedNote = useRef(justSaved);
  useEffect(() => {
    if (!focusSavedNote.current) return;
    focusSavedNote.current = false;
    savedNote.current?.focus();
  }, []);
  // 保存 is disabled while the save is on its way, which takes the focus off it.
  useEffect(() => {
    if (error !== null) saveButton.current?.focus();
  }, [error]);

  // S8 W1-A6 (audit S10): the default-workspace picker's own data source — every workspace,
  // regardless of status, so a currently-set (possibly disabled) id is still shown by name.
  // `list_workspaces` lists every workspace, so there is no typed-id field: an id the list does
  // not know (a purged workspace) is kept as its own option — shown, never silently replaced by
  // "无 None" — until the reader picks something else.
  const workspacesList = useCapabilityList<PlatformWorkspaceWire>(
    http,
    'list_workspaces',
    ALL_WORKSPACES,
    { autoLoadAll: true },
  );
  const workspaceOptions =
    workspacesList.state.status === 'ready' ? workspacesList.state.data.items : [];
  const workspacesLoading = workspacesList.state.status === 'loading';
  const currentWorkspaceUnknown =
    values.defaultWorkspaceId !== '' &&
    !workspaceOptions.some((ws) => ws.id === values.defaultWorkspaceId);

  function set(key: EditableKey, value: string): void {
    setValues((prev) => ({ ...prev, [key]: value }));
    setNothingToSave(false);
  }

  const dailyLimit = nullableCount(values.defaultDailyCallLimit);
  const monthlyBudget = nullableCount(values.defaultMonthlyTokenBudget);
  const passwordMinLength = Number(values.passwordMinLength.trim());
  const passwordMinLengthValid =
    Number.isInteger(passwordMinLength) && passwordMinLength >= 8 && passwordMinLength <= 128;
  const siteNameValid = values.siteName.trim().length > 0;
  const triggerInterval = boundedCount(
    values.triggerMinIntervalMinutes,
    TRIGGER_MIN_INTERVAL_FLOOR_MINUTES,
    TRIGGER_INTERVAL_MAX_MINUTES,
  );
  const triggerLimit = boundedCount(
    values.triggerActiveLimitPerPerson,
    TRIGGER_ACTIVE_LIMIT_FLOOR,
    TRIGGER_ACTIVE_LIMIT_CEILING,
  );
  const promptBudget = promptBudgetOf(values);
  const retentionDays = boundedCount(
    values.attachmentRetentionDays,
    ATTACHMENT_RETENTION_MIN_DAYS,
    ATTACHMENT_RETENTION_MAX_DAYS,
  );
  const retentionRange = `${ATTACHMENT_RETENTION_MIN_DAYS}–${ATTACHMENT_RETENTION_MAX_DAYS}`;
  const intervalRange = `${TRIGGER_MIN_INTERVAL_FLOOR_MINUTES}–${TRIGGER_INTERVAL_MAX_MINUTES}`;
  const limitRange = `${TRIGGER_ACTIVE_LIMIT_FLOOR}–${TRIGGER_ACTIVE_LIMIT_CEILING}`;
  const valid =
    siteNameValid &&
    passwordMinLengthValid &&
    dailyLimit !== undefined &&
    monthlyBudget !== undefined &&
    triggerInterval !== undefined &&
    triggerLimit !== undefined &&
    promptBudget !== null &&
    retentionDays !== undefined;
  // DoD item 4: a disabled 保存 says which field still needs fixing (the field labels' own words).
  const missing = [
    siteNameValid ? null : t('填写站点名', 'enter a site name'),
    dailyLimit !== undefined ? null : t('改正默认每日调用上限', 'fix the default daily call limit'),
    monthlyBudget !== undefined
      ? null
      : t('改正默认每月 token 预算', 'fix the default monthly token budget'),
    passwordMinLengthValid ? null : t('密码最短长度填 8–128', 'set the password minimum to 8–128'),
    triggerInterval !== undefined
      ? null
      : t(
          `定时任务的最短间隔填 ${intervalRange}`,
          `set the scheduled-task interval to ${intervalRange}`,
        ),
    triggerLimit !== undefined
      ? null
      : t(`每人生效的定时任务数填 ${limitRange}`, `set the per-person limit to ${limitRange}`),
    promptBudget !== null
      ? null
      : t('改正「一段话」每次运行的预算', 'fix the budget of a sentence’s run'),
    retentionDays !== undefined
      ? null
      : t(
          `附件在对话归档后保留的天数填 ${retentionRange}`,
          `set the days files are kept after archiving to ${retentionRange}`,
        ),
  ].filter((item): item is string => item !== null);

  /** Only the keys whose value actually differs from the loaded row — `update_platform_settings`
   *  leaves everything omitted untouched. */
  function buildPatch(): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    if (values.siteName.trim() !== initial.siteName) patch.siteName = values.siteName.trim();
    if (values.announcement !== initial.announcement) patch.announcement = values.announcement;
    if (values.instanceInstructions !== initial.instanceInstructions) {
      patch.instanceInstructions = values.instanceInstructions;
    }
    const workspaceId = nullableText(values.defaultWorkspaceId);
    if (workspaceId !== initial.defaultWorkspaceId) patch.defaultWorkspaceId = workspaceId;
    if (dailyLimit !== initial.defaultDailyCallLimit) patch.defaultDailyCallLimit = dailyLimit;
    if (monthlyBudget !== initial.defaultMonthlyTokenBudget) {
      patch.defaultMonthlyTokenBudget = monthlyBudget;
    }
    if (values.defaultPlatformRole !== initial.defaultPlatformRole) {
      patch.defaultPlatformRole = values.defaultPlatformRole;
    }
    if (passwordMinLength !== initial.passwordMinLength) {
      patch.passwordMinLength = passwordMinLength;
    }
    if (triggersEnabled !== initial.triggersEnabled) patch.triggersEnabled = triggersEnabled;
    if (triggerInterval !== initial.triggerMinIntervalMinutes) {
      patch.triggerMinIntervalMinutes = triggerInterval;
    }
    if (triggerLimit !== initial.triggerActiveLimitPerPerson) {
      patch.triggerActiveLimitPerPerson = triggerLimit;
    }
    if (promptBudget !== null && !sameBudget(promptBudget, initial.triggerPromptBudget)) {
      patch.triggerPromptBudget = promptBudget;
    }
    if (attachmentsEnabled !== initial.attachmentsEnabled) {
      patch.attachmentsEnabled = attachmentsEnabled;
    }
    if (attachmentImagesEnabled !== initial.attachmentImagesEnabled) {
      patch.attachmentImagesEnabled = attachmentImagesEnabled;
    }
    if (attachmentDocumentsEnabled !== initial.attachmentDocumentsEnabled) {
      patch.attachmentDocumentsEnabled = attachmentDocumentsEnabled;
    }
    if (retentionDays !== initial.attachmentRetentionDaysAfterArchive) {
      patch.attachmentRetentionDaysAfterArchive = retentionDays;
    }
    return patch;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!valid || submitting) return;
    const patch = buildPatch();
    setShowSaved(false);
    if (Object.keys(patch).length === 0) {
      setNothingToSave(true);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      onSaved(await http.call<PlatformSettingsWire>('update_platform_settings', patch));
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      className="stack"
      onSubmit={(event) => void handleSubmit(event)}
      onChange={() => setShowSaved(false)}
      noValidate
      data-testid="platform-settings-form"
    >
      <p className="text-3 text-small" data-testid="platform-settings-version">
        {t(`版本 ${initial.version} · `, `Version ${initial.version} · `)}
        {initial.updatedAt === null
          ? t('从未修改', 'never changed')
          : t(
              <>
                上次修改于 <span data-volatile="">{formatDateTime(initial.updatedAt)}</span>
              </>,
              <>
                last changed <span data-volatile="">{formatDateTime(initial.updatedAt)}</span>
              </>,
            )}
      </p>
      <FormCard>
        <FormCardSection title={t('站点', 'Site')}>
          <div className="stack">
            <Field
              id="ps-site-name"
              label={t('站点名', 'Site name')}
              required
              error={siteNameValid ? null : t('不能为空', 'Cannot be empty')}
            >
              <Input
                id="ps-site-name"
                value={values.siteName}
                onChange={(event) => set('siteName', event.target.value)}
                disabled={submitting}
                invalid={!siteNameValid}
              />
            </Field>

            <Field
              id="ps-announcement"
              label={t('公告', 'Announcement')}
              hint={t(
                '目前只保存在平台设置里，控制台还不会显示给成员。',
                'Only kept with the platform settings for now; the console does not show it to members yet.',
              )}
            >
              <Textarea
                id="ps-announcement"
                value={values.announcement}
                onChange={(event) => set('announcement', event.target.value)}
                disabled={submitting}
                rows={3}
              />
            </Field>
          </div>
        </FormCardSection>

        <FormCardSection title={t('agent 全局指令', 'Instance instructions')}>
          <div className="stack">
            <Notice tone="warn">
              {t(
                '这会附加到所有 agent 的 system prompt；只对之后启动的容器生效。',
                "Appended to every agent's system prompt — takes effect for containers started afterwards.",
              )}
            </Notice>
            <Field id="ps-instance-instructions" label={t('附加指令', 'Appended instructions')}>
              <Textarea
                id="ps-instance-instructions"
                value={values.instanceInstructions}
                onChange={(event) => set('instanceInstructions', event.target.value)}
                disabled={submitting}
                rows={5}
              />
            </Field>
          </div>
        </FormCardSection>

        <FormCardSection title={t('默认值', 'Defaults')}>
          <div className="stack">
            <Field
              id="ps-default-workspace"
              label={t('默认工作区', 'Default workspace')}
              hint={t(
                '新建用户默认加入的工作区；留空 = 不自动加入。',
                'The workspace new users join; empty = none.',
              )}
            >
              <Select
                id="ps-default-workspace"
                value={values.defaultWorkspaceId}
                onChange={(event) => set('defaultWorkspaceId', event.target.value)}
                disabled={submitting || workspacesLoading}
              >
                <option value="">{t('无', 'None')}</option>
                {workspaceOptions.map((ws) =>
                  // S11 AA3a: a trial workspace is never the default (`update_platform_settings`
                  // refuses it, `trial_workspace`), so it is listed but not pickable — unless it
                  // already is the stored value, which stays shown by name.
                  ws.purpose === 'admin_trial' ? (
                    <option
                      key={ws.id}
                      value={ws.id}
                      disabled={ws.id !== values.defaultWorkspaceId}
                    >
                      {`${ws.name}${t('（试验工作区，不能设为默认）', ' (trial workspace — cannot be the default)')}`}
                    </option>
                  ) : (
                    <option key={ws.id} value={ws.id}>
                      {ws.status === 'disabled'
                        ? `${ws.name}${t('（已停用）', ' (disabled)')}`
                        : ws.name}
                    </option>
                  ),
                )}
                {currentWorkspaceUnknown ? (
                  <option value={values.defaultWorkspaceId}>
                    {workspacesLoading
                      ? t('正在读取工作区…', 'Loading workspaces…')
                      : workspacesList.state.status === 'error'
                        ? t(
                            `当前设置（${values.defaultWorkspaceId}）`,
                            `Current setting (${values.defaultWorkspaceId})`,
                          )
                        : t(
                            `已不存在的工作区（${values.defaultWorkspaceId}）`,
                            `A workspace that no longer exists (${values.defaultWorkspaceId})`,
                          )}
                  </option>
                ) : null}
              </Select>
            </Field>

            {workspacesList.state.status === 'error' ? (
              <ErrorBanner
                error={workspacesList.state.error}
                title={t('无法读取工作区列表', 'Could not load the workspace list')}
                onRetry={() => void workspacesList.reload()}
                testId="platform-settings-workspaces-error"
              />
            ) : null}

            <p className="text-3 text-small" data-testid="platform-settings-default-model-hint">
              {t(
                <>
                  默认入口模型在
                  <a href={hrefs.platformModels()} className="link-inline">
                    {t('模型与供应商', 'Models & providers')}
                  </a>
                  页设置（经目录校验）。
                </>,
                <>
                  The default entry model is set on the{' '}
                  <a href={hrefs.platformModels()} className="link-inline">
                    {t('模型与供应商', 'Models & providers')}
                  </a>{' '}
                  page (validated against the catalog there).
                </>,
              )}
            </p>

            <div className="settings-pair">
              <Field
                id="ps-default-daily-call-limit"
                label={t('默认每日调用上限', 'Default daily call limit')}
                hint={t('留空 = 不限。', 'Empty = none.')}
                error={
                  dailyLimit === undefined
                    ? t('必须是非负整数', 'Must be a non-negative integer')
                    : null
                }
              >
                <Input
                  id="ps-default-daily-call-limit"
                  value={values.defaultDailyCallLimit}
                  onChange={(event) => set('defaultDailyCallLimit', event.target.value)}
                  disabled={submitting}
                  invalid={dailyLimit === undefined}
                  inputMode="numeric"
                  mono
                />
              </Field>

              <Field
                id="ps-default-monthly-token-budget"
                label={t('默认每月 token 预算', 'Default monthly token budget')}
                hint={t('留空 = 不限。', 'Empty = none.')}
                error={
                  monthlyBudget === undefined
                    ? t('必须是非负整数', 'Must be a non-negative integer')
                    : null
                }
              >
                <Input
                  id="ps-default-monthly-token-budget"
                  value={values.defaultMonthlyTokenBudget}
                  onChange={(event) => set('defaultMonthlyTokenBudget', event.target.value)}
                  disabled={submitting}
                  invalid={monthlyBudget === undefined}
                  inputMode="numeric"
                  mono
                />
              </Field>
            </div>

            <div className="settings-pair">
              <Field
                id="ps-default-platform-role"
                label={t('新用户默认平台角色', 'Default platform role')}
              >
                <Select
                  id="ps-default-platform-role"
                  value={values.defaultPlatformRole}
                  onChange={(event) =>
                    set('defaultPlatformRole', event.target.value as PlatformRoleWire)
                  }
                  disabled={submitting}
                >
                  <option value="user">{platformRoleLabel('user', t)}</option>
                  <option value="admin">{platformRoleLabel('admin', t)}</option>
                </Select>
              </Field>

              <Field
                id="ps-password-min-length"
                label={t('密码最短长度', 'Password minimum length')}
                hint={t('8–128。', '8–128.')}
                error={
                  passwordMinLengthValid
                    ? null
                    : t('必须是 8–128 的整数', 'Must be an integer 8–128')
                }
              >
                <Input
                  id="ps-password-min-length"
                  value={values.passwordMinLength}
                  onChange={(event) => set('passwordMinLength', event.target.value)}
                  disabled={submitting}
                  invalid={!passwordMinLengthValid}
                  inputMode="numeric"
                  mono
                />
              </Field>
            </div>
          </div>
        </FormCardSection>

        <FormCardSection title={t('定时任务', 'Scheduled tasks')}>
          <div className="stack" data-testid="platform-settings-triggers">
            <div className="stack-s">
              <label className="checkbox">
                <input
                  type="checkbox"
                  id="ps-triggers-enabled"
                  checked={triggersEnabled}
                  onChange={(event) => {
                    setTriggersEnabled(event.currentTarget.checked);
                    setNothingToSave(false);
                  }}
                  disabled={submitting}
                  aria-describedby="ps-triggers-enabled-hint"
                  data-testid="platform-settings-triggers-enabled"
                />
                <span>{t('允许定时任务', 'Allow scheduled tasks')}</span>
              </label>
              <p id="ps-triggers-enabled-hint" className="field-hint">
                {t(
                  '默认关。关着时，定时任务不能生效，已生效的到点也不运行；关上不改变任何定时任务的状态，已经发起的目标照常进行。',
                  'Off by default. While off, no scheduled task can be made active and none runs at its time; turning it off changes no task’s state, and goals already started go on.',
                )}
              </p>
              {triggersEnabled && !initial.triggersEnabled ? (
                <Notice tone="warn" testId="platform-settings-triggers-turning-on">
                  {t(
                    '保存后，生效中的定时任务会以各自创建人的名义发起目标：关着期间到过点的，保存后马上补跑最近的一次，更早的只记为错过；其余的到点再跑。',
                    'Once saved, active scheduled tasks start goals in their creators’ names: one whose time came while this was off runs its latest missed time right away and records the earlier ones as missed; the rest run when their time comes.',
                  )}
                </Notice>
              ) : null}
            </div>

            <div className="settings-pair">
              <Field
                id="ps-trigger-min-interval"
                label={t('两次运行的最短间隔（分钟）', 'Shortest interval between runs (minutes)')}
                hint={t(
                  `${intervalRange}，默认 15。比这更密的调度建不了也改不成；只约束之后生效或改动的定时任务，已生效的照旧。`,
                  `${intervalRange}, 15 by default. A schedule that runs more often is refused; applies to tasks made active or changed afterwards, not to those already active.`,
                )}
                error={
                  triggerInterval === undefined
                    ? t(`必须是 ${intervalRange} 的整数`, `Must be an integer ${intervalRange}`)
                    : null
                }
              >
                <Input
                  id="ps-trigger-min-interval"
                  value={values.triggerMinIntervalMinutes}
                  onChange={(event) => set('triggerMinIntervalMinutes', event.target.value)}
                  disabled={submitting}
                  invalid={triggerInterval === undefined}
                  inputMode="numeric"
                  mono
                />
              </Field>

              <Field
                id="ps-trigger-active-limit"
                label={t('每人同时生效的定时任务数', 'Active scheduled tasks per person')}
                hint={t(
                  `${limitRange}，默认 5。暂停中的不算；只约束之后生效的，已生效的照旧。`,
                  `${limitRange}, 5 by default. Paused ones do not count; applies to tasks made active afterwards, not to those already active.`,
                )}
                error={
                  triggerLimit === undefined
                    ? t(`必须是 ${limitRange} 的整数`, `Must be an integer ${limitRange}`)
                    : null
                }
              >
                <Input
                  id="ps-trigger-active-limit"
                  value={values.triggerActiveLimitPerPerson}
                  onChange={(event) => set('triggerActiveLimitPerPerson', event.target.value)}
                  disabled={submitting}
                  invalid={triggerLimit === undefined}
                  inputMode="numeric"
                  mono
                />
              </Field>
            </div>

            <fieldset className="stack-s" data-testid="platform-settings-prompt-budget">
              <legend className="field-label mb-2">
                {t('「一段话」每次运行的预算', 'Budget of each run of a sentence')}
              </legend>
              <div className="row-wrap">
                {(
                  [
                    ['promptMaxTokens', 'Token'],
                    ['promptMaxSteps', t('步骤尝试', 'Step attempts')],
                    ['promptMaxRevisions', t('计划修订', 'Plan revisions')],
                    ['promptMaxWallClockMinutes', t('用时（分钟）', 'Wall clock (minutes)')],
                  ] as const
                ).map(([key, label]) => (
                  <Field key={key} id={`ps-${key}`} label={label}>
                    <Input
                      id={`ps-${key}`}
                      value={values[key]}
                      onChange={(event) => set(key, event.target.value)}
                      disabled={submitting}
                      invalid={promptBudget === null}
                      inputMode="numeric"
                      mono
                      data-testid={`platform-settings-${key}`}
                    />
                  </Field>
                ))}
              </div>
              {promptBudget === null ? (
                <p className="field-error" role="alert">
                  {t(
                    'Token 与步骤尝试是 1 以上的整数，计划修订是 0 以上的整数，用时是大于 0 的分钟数',
                    'Tokens and step attempts are whole numbers from 1, plan revisions from 0, and the wall clock is minutes above 0',
                  )}
                </p>
              ) : (
                <p className="field-hint">
                  {t(
                    '把一段话交给只读 Worker 的定时任务，没写预算时每次就用这个，写了也不能超过它（逐项）。调低只约束之后生效或改动的，已生效的照旧。',
                    'What a scheduled task that hands a sentence to the read-only Worker gets for each run when it names none, and the most it may name, field by field. Lowering it applies to tasks made active or changed afterwards, not to those already active.',
                  )}
                </p>
              )}
            </fieldset>
          </div>
        </FormCardSection>

        <FormCardSection title={t('对话附件', 'Chat files')}>
          <div className="stack" data-testid="platform-settings-attachments">
            <div className="stack-s">
              <label className="checkbox">
                <input
                  type="checkbox"
                  id="ps-attachments-enabled"
                  checked={attachmentsEnabled}
                  onChange={(event) => {
                    setAttachmentsEnabled(event.currentTarget.checked);
                    setNothingToSave(false);
                  }}
                  disabled={submitting}
                  aria-describedby="ps-attachments-enabled-hint"
                  data-testid="platform-settings-attachments-enabled"
                />
                <span>{t('允许对话附件', 'Allow chat files')}</span>
              </label>
              <p id="ps-attachments-enabled-hint" className="field-hint">
                {t(
                  '默认关。关着时，对话里不能上传新文件；已经存下的文件照常能读、能随消息发出、能移除。',
                  'Off by default. While off, no new file can be uploaded in a chat; files already stored can still be read, sent with a message and removed.',
                )}
              </p>
              {attachmentsEnabled && !initial.attachmentsEnabled ? (
                <Notice tone="warn" testId="platform-settings-attachments-turning-on">
                  {t(
                    '保存后，成员可以在对话里上传文本文件。文件先查有没有密钥、密码和评测用例的内容，查过才给入口智能体读；内容存在数据库里，计入各工作区的附件存储配额。',
                    'Once saved, members can upload text files in their chats. Each file is first checked for keys, passwords and evaluation content, and only then can the entry agent read it; the content is stored in the database and counts toward each workspace’s file storage quota.',
                  )}
                </Notice>
              ) : null}
            </div>

            {/* C-005 AT3 (design 4.15 D1): images are a switch of their own — an image has no text
             *  to check, so turning on chat files does not turn them on; and while chat files are
             *  off, images are off whatever this one says (the kernel's rule), so it waits greyed
             *  with the reason. */}
            <div className="stack-s">
              <label className="checkbox">
                <input
                  type="checkbox"
                  id="ps-attachment-images-enabled"
                  checked={attachmentImagesEnabled}
                  onChange={(event) => {
                    setAttachmentImagesEnabled(event.currentTarget.checked);
                    setNothingToSave(false);
                  }}
                  disabled={submitting || !attachmentsEnabled}
                  aria-describedby="ps-attachment-images-enabled-hint"
                  data-testid="platform-settings-attachment-images-enabled"
                />
                <span>{t('允许对话里的图片', 'Allow images in chats')}</span>
              </label>
              <p id="ps-attachment-images-enabled-hint" className="field-hint">
                {attachmentsEnabled
                  ? t(
                      '默认关，与对话附件分开打开。图片只交给标了「能看图」的模型；关着时不能上传新图片，已经存下的照常能读、能移除。',
                      'Off by default, turned on apart from chat files. Images go only to a model marked as taking images; while off, no new image can be uploaded, and those already stored can still be read and removed.',
                    )
                  : t(
                      '对话附件关着时，图片也关着。先打开上面的「允许对话附件」。',
                      'While chat files are off, images are off too. Turn on Allow chat files above first.',
                    )}
              </p>
              {attachmentsEnabled && attachmentImagesEnabled && !initial.attachmentImagesEnabled ? (
                <Notice tone="warn" testId="platform-settings-attachment-images-turning-on">
                  {t(
                    '保存后，成员可以在对话里上传 PNG、JPEG、WebP 图片。图片里没有能查的文字，不像文本文件那样查密钥和密码；只有入口智能体那一轮用的模型标了「能看图」才交给它，交出前只留画面，去掉文件里地点、设备、作者之类的文字。图片计入各工作区的附件存储配额。',
                    'Once saved, members can upload PNG, JPEG and WebP images in their chats. An image has no text to check, so it is not checked for keys and passwords as a text file is; it goes to the entry agent only when the model that turn runs on is marked as taking images, and only the picture goes — the text a file holds beside it, such as a place, a device or an author, is left out. Images count toward each workspace’s file storage quota.',
                  )}
                </Notice>
              ) : null}
            </div>

            {/* C-005 AT4d (docs/attachment-parser-design-2026-12-11.md 7.1, 10): documents,
             *  workbooks and PDFs are one switch of their own — they are read by a parser apart
             *  from the kernel, so an operator can stop them alone (a security notice on the
             *  parser) without stopping text files or images. Like images, it is off while chat
             *  files are off, so it waits greyed with the reason. Turning it off also stops the
             *  files taken but not yet read from going to the parser, which is said before saving. */}
            <div className="stack-s">
              <label className="checkbox">
                <input
                  type="checkbox"
                  id="ps-attachment-documents-enabled"
                  checked={attachmentDocumentsEnabled}
                  onChange={(event) => {
                    setAttachmentDocumentsEnabled(event.currentTarget.checked);
                    setNothingToSave(false);
                  }}
                  disabled={submitting || !attachmentsEnabled}
                  aria-describedby="ps-attachment-documents-enabled-hint"
                  data-testid="platform-settings-attachment-documents-enabled"
                />
                <span>
                  {t(
                    '允许对话里的文档、表格和 PDF 文件',
                    'Allow documents, workbooks and PDFs in chats',
                  )}
                </span>
              </label>
              <p id="ps-attachment-documents-enabled-hint" className="field-hint">
                {attachmentsEnabled
                  ? t(
                      '默认关，与对话附件分开打开。三类由单独的解析服务读成文字；平台没配解析服务时，打开了也不收。关着时不能上传，已经收下还没读的不再去读、上传半小时后记为没读成，已经读好的照常能读、能移除。',
                      'Off by default, turned on apart from chat files. All three are read into text by a parser of their own; on a platform with no parser configured, none is taken even while this is on. While off, none can be uploaded, those taken but not yet read are not read and fail half an hour after their upload, and those already read can still be read and removed.',
                    )
                  : t(
                      '对话附件关着时，文档、表格和 PDF 也关着。先打开上面的「允许对话附件」。',
                      'While chat files are off, documents, workbooks and PDFs are off too. Turn on Allow chat files above first.',
                    )}
              </p>
              {attachmentsEnabled &&
              attachmentDocumentsEnabled &&
              !initial.attachmentDocumentsEnabled ? (
                <Notice tone="warn" testId="platform-settings-attachment-documents-turning-on">
                  {t(
                    '保存后，成员可以在对话里上传 .docx 文档、.xlsx 表格和 PDF。它们交给单独的解析服务读成文字，扫描件里的字不读；读出的文字与文本文件一样，先查密钥、密码和评测用例的内容，查过才给入口智能体读。计入各工作区的附件存储配额。',
                    'Once saved, members can upload .docx documents, .xlsx workbooks and PDFs in their chats. A parser of their own reads them into text, and the words in a scan are not read; the text is then checked for keys, passwords and evaluation content as a text file is, and only then can the entry agent read it. They count toward each workspace’s file storage quota.',
                  )}
                </Notice>
              ) : null}
              {attachmentsEnabled &&
              !attachmentDocumentsEnabled &&
              initial.attachmentDocumentsEnabled ? (
                <Notice tone="warn" testId="platform-settings-attachment-documents-turning-off">
                  {t(
                    '保存后，新的文档、表格和 PDF 立刻不收；已经收下还没读的不再交给解析服务，半小时后记为没读成，成员可以重传。已经读好的照常能读，读它们不经过解析服务。',
                    'Once saved, no new document, workbook or PDF is taken; those taken but not yet read no longer go to the parser and are marked as not read after half an hour, and members can upload them again. Those already read can still be read, without going through the parser.',
                  )}
                </Notice>
              ) : null}
            </div>

            <Field
              id="ps-attachment-retention"
              label={t('对话归档后附件保留的天数', 'Days files are kept after a chat is archived')}
              hint={t(
                `${retentionRange}，默认 30。到期的文件转为「已过期」，内容删除；归档后又恢复的对话不受影响。`,
                `${retentionRange}, 30 by default. A file past it becomes expired and its content is deleted; a chat restored from the archive is not affected.`,
              )}
              error={
                retentionDays === undefined
                  ? t(`必须是 ${retentionRange} 的整数`, `Must be an integer ${retentionRange}`)
                  : null
              }
            >
              <Input
                id="ps-attachment-retention"
                value={values.attachmentRetentionDays}
                onChange={(event) => set('attachmentRetentionDays', event.target.value)}
                disabled={submitting}
                invalid={retentionDays === undefined}
                inputMode="numeric"
                mono
              />
            </Field>
          </div>
        </FormCardSection>

        <FormCardSection title={t('环境管理员', 'Environment administrators')}>
          <div className="stack-s">
            <p className="text-3 text-small">
              {t(
                '由主机环境配置指定，只读；这些登录名始终是管理员，页面上不可停用或降级。',
                'Set by the host configuration, read-only; these logins are always administrators and can be neither disabled nor demoted from the console.',
              )}
            </p>
            {/* S8 W1-A10 (audit S14): the env var name is an implementation detail an operator who
             *  set it already knows — never inline, behind a disclosure instead. */}
            <details className="disclosure">
              <summary>{t('技术细节', 'Technical details')}</summary>
              <p className="text-3 text-small mono">NEXTTIME_PLATFORM_ADMINS</p>
            </details>
            <div className="row-wrap" data-testid="platform-settings-env-admins">
              {initial.envAdmins.length === 0 ? (
                <span className="text-3">—</span>
              ) : (
                initial.envAdmins.map((login) => (
                  // C17: a login is a label, not a status — no StatusChip machine fits; the `tag`
                  // class is what the users page's own `env` badge wears for the same logins.
                  <span key={login} className="tag mono" data-testid="platform-settings-env-admin">
                    {login}
                  </span>
                ))
              )}
            </div>
          </div>
        </FormCardSection>

        <FormCardSection>
          <PlatformError
            error={error}
            title={t('无法保存平台设置', 'Could not save the platform settings')}
            testId="platform-settings-save-error"
          />
          {nothingToSave ? (
            <p className="field-hint" data-testid="platform-settings-unchanged">
              {t('没有改动', 'Nothing has changed')}
            </p>
          ) : null}

          <div className="row" style={{ justifyContent: 'flex-end' }}>
            {showSaved ? (
              <p
                ref={savedNote}
                tabIndex={-1}
                className="settings-saved"
                data-testid="platform-settings-saved"
              >
                <Icon name="check" size="s" />
                {t(`已保存，版本 ${initial.version}`, `Saved, version ${initial.version}`)}
              </p>
            ) : null}
            <StillNeeded items={missing} hidden={submitting} testId="platform-settings-missing" />
            <Button
              ref={saveButton}
              type="submit"
              variant="primary"
              loading={submitting}
              disabled={!valid}
            >
              {t('保存', 'Save')}
            </Button>
          </div>
        </FormCardSection>
      </FormCard>
    </form>
  );
}
