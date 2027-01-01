import {
  DISPLAY_NAME_MAX_LENGTH,
  type PlatformRoleWire,
  type ResetUserPasswordResultWire,
  type UserWire,
} from '@nexttime/shared';
import { useEffect, useRef, useState } from 'react';
import { useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { type Translate, sentenceGap, useT } from '../../lib/i18n.js';
import { platformRoleLabel, roleLabel } from '../../lib/labels.js';
import { nameOverflow, nameTooLongText } from '../../lib/name-input.js';
import { passwordLengthProblem } from '../../lib/password-rule.js';
import { envAdminTitle } from '../../lib/platform-errors.js';
import { SavedNote } from '../../lib/saved-note.js';
import { deriveUserStatus } from '../../lib/status-tone.js';
import { sameDisplayName, useUserDirectoryTap } from '../../lib/users-directory.js';
import { soleOwnedWorkspaces, useActiveWorkspaces } from '../../lib/users-workspace-picker.js';
import { Confirm } from '../kit/confirm.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Button } from '../ui/Button.js';
import { CopyId } from '../ui/CopyId.js';
import { Field, Input, Select } from '../ui/Field.js';
import { Notice } from '../ui/Notice.js';
import { StatusChip } from '../ui/StatusChip.js';
import { PlatformError } from './PlatformError.js';
import { UserPicker } from './UserPicker.js';

/** The part of the drawer the row's 「⋯」 asked for. */
export type UserDetailStart = 'budget' | 'password' | 'merge' | 'disable';

/** 取消, in the question 「停用…」 asks. */
const DISABLE_CANCEL = '[data-testid="user-disable-cancel"]';

/** What has focus when the drawer opens at that part. */
const START_FOCUS: Readonly<Record<UserDetailStart, string>> = {
  budget: '#ud-daily-call-limit',
  password: '#ud-password',
  merge: '#ud-merge-target',
  disable: DISABLE_CANCEL,
};

/** 「停用…」 on a user who cannot be disabled: the reason, in place of the question. */
const STATUS_SECTION = '[data-testid="user-status-section"]';

export interface UserDetailPanelProps {
  readonly http: CapabilityCaller;
  readonly user: UserWire;
  /** `NEXTTIME_PLATFORM_ADMINS` logins (design §6.6) — never disabled, never demoted. */
  readonly envAdmins: readonly string[];
  /** Opened from the row's menu: this part is in view with focus, and 「停用…」 is asked at once. */
  readonly start?: UserDetailStart;
  /** This row is the signed-in user — the kernel refuses `self_disable`, so no 「停用」 is offered
   *  (console legacy sweep 2026-10-16: a button that is always refused is not shown). */
  readonly isSelf?: boolean;
  /** A capability that answered with a fresh `UserWire` for this row. */
  readonly onChanged: (user: UserWire) => void;
  /** `merge_user` folded this row into another — the row is gone, the list must be re-read. */
  readonly onMerged: () => void;
  readonly onTemporaryPassword: (login: string, password: string) => void;
  readonly onOpenMemberships: () => void;
}

/** `null` for an empty (or all-separator) box (= inherit the platform default), `undefined` for anything that is not
 *  a non-negative integer (the caller refuses to submit). */
function parseBudget(raw: string): number | null | undefined {
  // Thousands separators are fine ("1,000,000" / "1 000" / "1_000"): strip, don't refuse.
  const trimmed = raw.replace(/[,_\s]/g, '');
  if (trimmed === '') return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0) return undefined;
  return value;
}

/** Says what a valid budget looks like instead of just "invalid". */
function budgetRuleError(raw: string, t: Translate): string {
  return t(
    `“${raw.trim()}”不是有效的预算：请填不小于 0 的整数（可用 , 或空格分隔千位），留空表示用平台默认值。`,
    `“${raw.trim()}” is not a valid budget: enter a whole number of 0 or more (thousands separators , or spaces are fine), or leave it empty for the platform default.`,
  );
}

function budgetInput(value: number | null): string {
  return value === null ? '' : String(value);
}

/**
 * components/platform/UserDetailPanel: one row's drawer body on the users page (P-A1, design
 * §6.1's row actions) — `update_user` (display name + platform role), `set_user_budget`,
 * `reset_user_password`, `set_user_status`, `merge_user`, plus the way into the memberships
 * drawer. Disabling gets a same-drawer confirm step, the shape `PrincipalDetail` established for
 * `disable_principal` (it revokes every console and workspace session the user holds); re-enabling
 * is not destructive and acts directly.
 *
 * R-45 (review 2026-10-02): `merge_user` hard-deletes this row and hands its memberships and roles
 * to the target, so it sits behind `kit/confirm tier="irreversible"` — retype the *target's* login
 * (the real risk is folding into the wrong, live account) — with one impact line per membership
 * that moves. Only active accounts are offered as targets.
 *
 * A login listed in `NEXTTIME_PLATFORM_ADMINS` can be neither disabled nor demoted — the kernel
 * refuses it with `protected_admin`, and this panel says so up front (disabled control plus the
 * `title` explanation) instead of offering a button that can only fail.
 */
export function UserDetailPanel({
  http,
  user,
  start,
  envAdmins,
  isSelf = false,
  onChanged,
  onMerged,
  onTemporaryPassword,
  onOpenMemberships,
}: UserDetailPanelProps) {
  const t = useT();
  const protectedAdmin = envAdmins.includes(user.login);
  const root = useRef<HTMLDivElement>(null);
  // Every button of the status section goes away with what it does: focus left with it goes to the section.
  const focusAfterRender = useFocusAfterRender();
  const focusStatusSection = () =>
    focusAfterRender(() =>
      document.activeElement === document.body
        ? root.current?.querySelector<HTMLElement>(STATUS_SECTION)
        : null,
    );

  const [displayName, setDisplayName] = useState(user.displayName);
  const [platformRole, setPlatformRole] = useState<PlatformRoleWire>(user.platformRole);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<unknown | null>(null);
  // Inline "已保存" — set when a save lands, cleared on the next edit of that section.
  const [profileSaved, setProfileSaved] = useState(false);

  const [dailyCallLimit, setDailyCallLimit] = useState(budgetInput(user.dailyCallLimit));
  const [monthlyTokenBudget, setMonthlyTokenBudget] = useState(
    budgetInput(user.monthlyTokenBudget),
  );
  const [savingBudget, setSavingBudget] = useState(false);
  const [budgetError, setBudgetError] = useState<unknown | null>(null);
  const [budgetSaved, setBudgetSaved] = useState(false);

  const [customPassword, setCustomPassword] = useState('');
  const customPasswordProblem = passwordLengthProblem(customPassword, t);
  const [resetting, setResetting] = useState(false);
  // The kernel refuses it (`protected_admin`): only they change their own.
  const cannotReset = protectedAdmin && !isSelf;
  // A reset ends every session of the user's before the kernel answers. On one's own account that
  // is this page: a generated password would never be read.
  const mustTypePassword = isSelf && customPassword === '';
  const [resetError, setResetError] = useState<unknown | null>(null);

  const [confirmingDisable, setConfirmingDisable] = useState(false);
  // Legacy 353 (#614), same class: disabling a workspace's only owner is refused (`last_owner`,
  // `assertNotLastHumanOwnerAnywhere`) — said instead of offering it.
  const activeWorkspaces = useActiveWorkspaces(http);
  const soleOwned = soleOwnedWorkspaces(activeWorkspaces, user.id);
  const canDisable =
    user.status === 'active' && !isSelf && !protectedAdmin && soleOwned.length === 0;
  // Whether this user can be disabled is known once the workspaces are read: 「停用…」 waits for it.
  const startReady =
    start !== undefined && (start !== 'disable' || activeWorkspaces.state.status !== 'loading');
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, as the drawer opens at a part.
  useEffect(() => {
    if (!startReady || start === undefined) return;
    if (start === 'disable' && canDisable) setConfirmingDisable(true);
    // After the drawer's own focus on its first control, and after the question is on screen.
    const timer = setTimeout(() => {
      const target =
        root.current?.querySelector<HTMLElement>(START_FOCUS[start]) ??
        root.current?.querySelector<HTMLElement>(STATUS_SECTION);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: 'center' });
    }, 50);
    return () => clearTimeout(timer);
  }, [startReady]);
  const [changingStatus, setChangingStatus] = useState(false);
  const [statusError, setStatusError] = useState<unknown | null>(null);

  const [mergeTarget, setMergeTarget] = useState<UserWire | undefined>(undefined);
  const [confirmingMerge, setConfirmingMerge] = useState(false);
  // A pending account is usually a duplicate of someone who already has a real one — the same
  // display name is the strongest hint the directory carries, so those rows come first.
  const directory = useUserDirectoryTap(http, (candidate) =>
    sameDisplayName(candidate.displayName, user.displayName) ? 0 : 1,
  );
  // UX acceptance of #1185 (P2): only two memberships in one workspace that are not removed
  // clash (`merge_user` refuses them, `already_member`); where one is removed, that one is let go
  // and the other stays or moves. Said before the merge instead of after a refusal.
  const pairs =
    mergeTarget === undefined
      ? []
      : user.memberships.flatMap((ours) => {
          const theirs = mergeTarget.memberships.find((m) => m.workspaceId === ours.workspaceId);
          return theirs === undefined ? [] : [{ ours, theirs }];
        });
  const clashes = pairs.filter(({ ours, theirs }) => !ours.disabled && !theirs.disabled);
  // Legacy 725 (UX on #1189): and where each of the two is removed — this account's from this
  // drawer's 「管理成员资格」, the target's from the target's own drawer.
  const clashReason =
    clashes.length === 0 || mergeTarget === undefined
      ? undefined
      : t(
          `两个账户在工作区 ${clashes.map(({ ours }) => ours.workspaceName).join('、')} 都有没停用的成员资格：先在那里移出其中一个（${user.login} 的在本页「管理成员资格」里移出，${mergeTarget.login} 的在 ${mergeTarget.login} 的用户详情里移出）`,
          `Both accounts hold a membership that is not disabled in workspace ${clashes.map(({ ours }) => ours.workspaceName).join(', ')}: remove one of them there first (${user.login}'s under “Manage memberships” on this page, ${mergeTarget.login}'s in ${mergeTarget.login}'s user details)`,
        );
  const sameNameCandidates = directory.rows.filter(
    (candidate) =>
      candidate.id !== user.id &&
      candidate.status === 'active' &&
      candidate.hasPassword &&
      sameDisplayName(candidate.displayName, user.displayName),
  );

  const profileDirty =
    displayName.trim() !== user.displayName || platformRole !== user.platformRole;
  // #1476 follow-up: a display name saved before the cap (it took 200) still saves back unchanged.
  const displayNameOver =
    displayName.trim() === user.displayName
      ? 0
      : nameOverflow(displayName, DISPLAY_NAME_MAX_LENGTH);
  const parsedDaily = parseBudget(dailyCallLimit);
  const parsedMonthly = parseBudget(monthlyTokenBudget);
  const budgetValid = parsedDaily !== undefined && parsedMonthly !== undefined;
  const budgetDirty =
    dailyCallLimit !== budgetInput(user.dailyCallLimit) ||
    monthlyTokenBudget !== budgetInput(user.monthlyTokenBudget);

  async function saveProfile(): Promise<void> {
    if (!profileDirty || displayNameOver > 0 || savingProfile) return;
    const params: Record<string, unknown> = { userId: user.id };
    if (displayName.trim() !== user.displayName) params.displayName = displayName.trim();
    if (platformRole !== user.platformRole) params.platformRole = platformRole;
    setSavingProfile(true);
    setProfileError(null);
    setProfileSaved(false);
    try {
      onChanged(await http.call<UserWire>('update_user', params));
      setProfileSaved(true);
    } catch (err) {
      setProfileError(err);
    } finally {
      setSavingProfile(false);
    }
  }

  async function saveBudget(): Promise<void> {
    if (!budgetValid || !budgetDirty || savingBudget) return;
    setSavingBudget(true);
    setBudgetError(null);
    setBudgetSaved(false);
    try {
      onChanged(
        await http.call<UserWire>('set_user_budget', {
          userId: user.id,
          dailyCallLimit: parsedDaily,
          monthlyTokenBudget: parsedMonthly,
        }),
      );
      // Show the normalized numbers ("1,000" -> "1000") that were actually saved.
      setDailyCallLimit(budgetInput(parsedDaily));
      setMonthlyTokenBudget(budgetInput(parsedMonthly));
      setBudgetSaved(true);
    } catch (err) {
      setBudgetError(err);
    } finally {
      setSavingBudget(false);
    }
  }

  async function resetPassword(): Promise<void> {
    if (resetting || cannotReset || mustTypePassword) return;
    const params: Record<string, unknown> = { userId: user.id };
    if (customPassword.length > 0) params.password = customPassword;
    setResetting(true);
    setResetError(null);
    try {
      const result = await http.call<ResetUserPasswordResultWire>('reset_user_password', params);
      setCustomPassword('');
      onTemporaryPassword(user.login, result.temporaryPassword);
    } catch (err) {
      setResetError(err);
    } finally {
      setResetting(false);
    }
  }

  async function setStatus(status: 'active' | 'disabled'): Promise<void> {
    if (changingStatus) return;
    setChangingStatus(true);
    setStatusError(null);
    try {
      onChanged(await http.call<UserWire>('set_user_status', { userId: user.id, status }));
      setConfirmingDisable(false);
    } catch (err) {
      setStatusError(err);
    } finally {
      setChangingStatus(false);
      focusStatusSection();
    }
  }

  /** `kit/confirm`'s `onConfirm`: throws on failure so the tier keeps itself open with the error
   *  inline; closes itself on success. */
  async function merge(): Promise<void> {
    if (!mergeTarget) return;
    await http.call<UserWire>('merge_user', {
      sourceUserId: user.id,
      targetUserId: mergeTarget.id,
    });
    onMerged();
  }

  return (
    <div className="stack" data-testid="user-detail" ref={root}>
      <dl className="definition-list">
        <dt>{t('登录名', 'Login')}</dt>
        <dd className="mono">{user.login}</dd>
        <dt>ID</dt>
        <dd>
          <CopyId id={user.id} label={t('用户', 'user')} />
        </dd>
        <dt>{t('状态', 'Status')}</dt>
        <dd>
          <StatusChip
            machine="userStatus"
            status={deriveUserStatus(user)}
            size="s"
            testId="user-detail-status"
          />
        </dd>
        <dt>{t('最近登录', 'Last login')}</dt>
        <dd>
          {user.lastLoginAt === null ? (
            t('从未', 'Never')
          ) : (
            <time title={formatDateTime(user.lastLoginAt)}>
              {formatRelative(user.lastLoginAt, t)}
            </time>
          )}
        </dd>
        <dt>{t('创建', 'Created')}</dt>
        <dd>
          <time title={formatDateTime(user.createdAt)}>{formatRelative(user.createdAt, t)}</time>
        </dd>
      </dl>

      {protectedAdmin ? (
        <Notice tone="warn" testId="user-detail-env-admin">
          {envAdminTitle(t)}{' '}
          {t(
            '— 这个账户始终是管理员，不能在页面上停用或降级。',
            'This account is always an administrator and can be neither disabled nor demoted from here.',
          )}
        </Notice>
      ) : null}

      <div className="divider" />

      <Field
        id="ud-display-name"
        label={t('显示名', 'Display name')}
        error={nameTooLongText(displayNameOver, DISPLAY_NAME_MAX_LENGTH, t)}
      >
        <Input
          id="ud-display-name"
          value={displayName}
          onChange={(event) => {
            setDisplayName(event.target.value);
            setProfileSaved(false);
          }}
          disabled={savingProfile}
          invalid={displayNameOver > 0}
        />
      </Field>
      <Field id="ud-platform-role" label={t('平台角色', 'Platform role')}>
        <Select
          id="ud-platform-role"
          value={platformRole}
          onChange={(event) => {
            setPlatformRole(event.target.value as PlatformRoleWire);
            setProfileSaved(false);
          }}
          disabled={savingProfile || protectedAdmin}
        >
          <option value="user">{platformRoleLabel('user', t)}</option>
          <option value="admin">{platformRoleLabel('admin', t)}</option>
        </Select>
      </Field>
      <PlatformError error={profileError} title={t('无法保存', 'Could not update this user')} />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {profileSaved ? <SavedNote testId="user-profile-saved" /> : null}
        {/* ux-lint-allow-disabled: nothing changed yet — the fields above show the saved values —
            or the display name is too long, which its field says. */}
        <Button
          variant="secondary"
          onClick={() => void saveProfile()}
          loading={savingProfile}
          disabled={!profileDirty || displayNameOver > 0}
        >
          {t('保存', 'Save')}
        </Button>
      </div>

      <div className="divider" />

      <Field
        id="ud-daily-call-limit"
        label={t('每日调用上限', 'Daily call limit')}
        hint={t('留空 = 用平台默认值。', 'Empty = the platform default.')}
        error={parsedDaily === undefined ? budgetRuleError(dailyCallLimit, t) : null}
      >
        <Input
          id="ud-daily-call-limit"
          value={dailyCallLimit}
          onChange={(event) => {
            setDailyCallLimit(event.target.value);
            setBudgetSaved(false);
          }}
          disabled={savingBudget}
          invalid={parsedDaily === undefined}
          inputMode="numeric"
          placeholder={t('默认', 'default')}
          mono
        />
      </Field>
      <Field
        id="ud-monthly-token-budget"
        label={t('每月 token 预算', 'Monthly token budget')}
        hint={t('留空 = 用平台默认值。', 'Empty = the platform default.')}
        error={parsedMonthly === undefined ? budgetRuleError(monthlyTokenBudget, t) : null}
      >
        <Input
          id="ud-monthly-token-budget"
          value={monthlyTokenBudget}
          onChange={(event) => {
            setMonthlyTokenBudget(event.target.value);
            setBudgetSaved(false);
          }}
          disabled={savingBudget}
          invalid={parsedMonthly === undefined}
          inputMode="numeric"
          placeholder={t('默认', 'default')}
          mono
        />
      </Field>
      <PlatformError error={budgetError} title={t('无法保存预算', 'Could not set the budget')} />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {budgetSaved ? <SavedNote testId="user-budget-saved" /> : null}
        {/* ux-lint-allow-disabled: unchanged, or a field above shows its own rule error. */}
        <Button
          variant="secondary"
          onClick={() => void saveBudget()}
          loading={savingBudget}
          disabled={!budgetDirty || !budgetValid}
        >
          {t('保存预算', 'Save budget')}
        </Button>
      </div>

      <div className="divider" />

      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span>{t('成员资格', 'Memberships')}</span>
        <Button variant="secondary" size="s" icon="users" onClick={onOpenMemberships}>
          {t('管理成员资格', 'Manage memberships')} ({user.memberships.length})
        </Button>
      </div>

      <div className="divider" />

      <Field
        id="ud-password"
        label={t('重置密码', 'Reset password')}
        hint={
          isSelf
            ? t(
                '这是你自己的账户：重置后你会立即退出登录，来不及看到自动生成的密码，所以要自己填一个，至少 8 位；重新登录后必须修改。',
                'This is your own account: a reset signs you out at once, before a generated password could be read, so type one of at least 8 characters. You must change it after signing in again.',
              )
            : t(
                '留空则自动生成；自己填至少 8 位。新密码只显示一次，且首次登录必须修改。',
                'Empty generates one; a typed one needs at least 8 characters. It is shown once and must be changed on first login.',
              )
        }
        error={customPasswordProblem}
      >
        <Input
          id="ud-password"
          type="password"
          value={customPassword}
          onChange={(event) => setCustomPassword(event.target.value)}
          disabled={resetting || cannotReset}
          invalid={customPasswordProblem !== null}
          autoComplete="new-password"
          placeholder={isSelf ? undefined : t('自动生成', 'Auto-generate')}
          mono
        />
      </Field>
      <PlatformError error={resetError} title={t('无法重置密码', 'Could not reset the password')} />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <StillNeeded
          items={mustTypePassword ? [t('填写新密码', 'type the new password')] : []}
          reason={cannotReset ? envAdminTitle(t) : undefined}
          testId="user-reset-missing"
        />
        {/* ux-lint-allow-disabled: the password field above shows its length problem. */}
        <Button
          variant="secondary"
          icon="key"
          onClick={() => void resetPassword()}
          loading={resetting}
          disabled={customPasswordProblem !== null || cannotReset || mustTypePassword}
        >
          {t('重置密码', 'Reset password')}
        </Button>
      </div>

      <div className="divider" />

      <section
        className="stack-s"
        aria-label={t('账户状态', 'Account status')}
        data-testid="user-status-section"
        tabIndex={-1}
      >
        <PlatformError
          error={statusError}
          title={t('无法修改状态', 'Could not change the status')}
        />
        {user.status === 'disabled' ? (
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button
              variant="secondary"
              onClick={() => void setStatus('active')}
              loading={changingStatus}
            >
              {t('启用', 'Enable')}
            </Button>
          </div>
        ) : confirmingDisable ? (
          <div className="stack-s" data-testid="user-disable-confirm">
            <Notice tone="warn">
              {t(
                '停用会立即吊销该用户的全部控制台会话和各工作区会话；对话与上下文保留。',
                'Disabling revokes every console and workspace session immediately; conversations and context are kept.',
              )}
            </Notice>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <Button
                variant="ghost"
                onClick={() => {
                  setConfirmingDisable(false);
                  focusStatusSection();
                }}
                data-testid="user-disable-cancel"
              >
                {t('取消', 'Cancel')}
              </Button>
              <Button
                variant="danger"
                onClick={() => void setStatus('disabled')}
                loading={changingStatus}
              >
                {t('确认停用', 'Confirm disable')}
              </Button>
            </div>
          </div>
        ) : soleOwned.length > 0 ? (
          <p className="text-3 text-small" data-testid="user-sole-owner-no-disable">
            {t(
              `这位用户是${soleOwned.map((ws) => `「${ws.name}」`).join('、')}唯一的所有者，不能停用；先让另一位用户成为${soleOwned.length === 1 ? '这个工作区' : '这些工作区'}的所有者。`,
              `This user is the only owner of ${soleOwned.map((ws) => `“${ws.name}”`).join(', ')}, so they cannot be disabled — make another user an owner of ${soleOwned.length === 1 ? 'that workspace' : 'those workspaces'} first.`,
            )}
          </p>
        ) : isSelf ? (
          <p className="text-3 text-small" data-testid="user-self-no-disable">
            {t(
              '这是你自己的账户，不能在这里停用；需要停用时请另一位管理员来操作。',
              'This is your own account, so it cannot be disabled here — ask another administrator.',
            )}
          </p>
        ) : (
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <StillNeeded
              reason={protectedAdmin ? envAdminTitle(t) : undefined}
              testId="user-disable-missing"
            />
            <Button
              variant="danger"
              onClick={() => {
                setConfirmingDisable(true);
                focusAfterRender(() => root.current?.querySelector<HTMLElement>(DISABLE_CANCEL));
              }}
              disabled={protectedAdmin}
            >
              {t('停用', 'Disable')}
            </Button>
          </div>
        )}
      </section>

      {user.hasPassword ? null : (
        <>
          <div className="divider" />
          {/* `UserPicker` already leaves out disabled and not-yet-activated accounts — exactly
           *  the ones that make no sense as a merge target. */}
          <UserPicker
            http={directory.caller}
            id="ud-merge-target"
            label={t('合并到', 'Merge into')}
            hint={
              <>
                {t(
                  '把这个待激活账户的成员资格并入一个已有账户，然后删除它。',
                  "Folds this pending account's memberships into an existing one, then deletes it.",
                )}
                {sameNameCandidates.length > 0 ? (
                  <span data-testid="user-merge-same-name">
                    {sentenceGap(t)}
                    {t(
                      `同显示名的账户排在最前：${sameNameCandidates.map((c) => c.login).join('、')}。`,
                      `Accounts with the same display name are listed first: ${sameNameCandidates.map((c) => c.login).join(', ')}.`,
                    )}
                  </span>
                ) : null}
              </>
            }
            value={mergeTarget?.id ?? ''}
            onChange={(userId) => setMergeTarget(directory.find(userId))}
            exclude={[user.id]}
            testId="user-merge-target"
          />
          <Confirm
            tier="irreversible"
            open={confirmingMerge && mergeTarget !== undefined && clashReason === undefined}
            onOpenChange={setConfirmingMerge}
            anchor={
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <StillNeeded
                  items={
                    mergeTarget === undefined
                      ? [t('选择要合并到的账户', 'pick the account to merge into')]
                      : []
                  }
                  reason={clashReason}
                  testId="user-merge-missing"
                />
                <Button
                  variant="secondary"
                  onClick={() => setConfirmingMerge(true)}
                  disabled={mergeTarget === undefined || clashReason !== undefined}
                >
                  {t('合并', 'Merge')}
                </Button>
              </div>
            }
            title={t(
              `把 ${user.login} 合并到 ${mergeTarget?.login ?? ''}`,
              `Merge ${user.login} into ${mergeTarget?.login ?? ''}`,
            )}
            description={t(
              `${user.login} 这一行会被删除，不可撤销；下面的成员资格连同角色全部转给 ${mergeTarget?.login ?? ''}，此后由那个账户登录使用。请键入目标账户的登录名确认没有选错人。`,
              `The ${user.login} row is deleted and cannot be restored; every membership below moves, with its role, to ${mergeTarget?.login ?? ''}, who signs in to use them from then on. Type the target account's login to confirm it is the right person.`,
            )}
            target={mergeTarget?.login}
            impact={
              user.memberships.length === 0
                ? [t('没有要转移的成员资格', 'No memberships to move')]
                : [
                    // Legacy 719: a disabled account's memberships were held back only by its
                    // status; under an active target they act again — say so before the merge.
                    ...(user.status === 'disabled' && user.memberships.some((m) => !m.disabled)
                      ? [
                          t(
                            `${user.login} 已停用：合并后，下面没有移出的成员资格会以 ${mergeTarget?.login ?? ''} 的身份恢复可用，平台审计逐条记为「成员身份恢复可用」`,
                            `${user.login} is disabled: after the merge, the memberships below that were not removed are usable again as ${mergeTarget?.login ?? ''}, and the platform audit records each one as “Membership usable again”`,
                          ),
                        ]
                      : []),
                    ...user.memberships.map((membership) => {
                      const line = t(
                        `工作区 ${membership.workspaceName} · ${roleLabel(membership.role, t)}${membership.disabled ? '（已移出）' : ''}`,
                        `Workspace ${membership.workspaceName} · ${roleLabel(membership.role, t)}${membership.disabled ? ' (removed)' : ''}`,
                      );
                      const theirs = pairs.find(({ ours }) => ours === membership)?.theirs;
                      const to = mergeTarget?.login ?? '';
                      if (theirs === undefined) return `${line} → ${to}`;
                      // One of the two is disabled here (two that are not clash, above): that
                      // one no longer belongs to any account; the platform audit says whose it was.
                      // Legacy 725 (UX on #1189): where it is the target's, the target is a member
                      // here again, by this membership.
                      return membership.disabled
                        ? t(
                            `${line}：${to} 在这里已有成员资格，这一条不再属于任何账户（平台审计记下它原来属于谁）`,
                            `${line}: ${to} already holds a membership here, so this one no longer belongs to any account (the platform audit records whose it was)`,
                          )
                        : t(
                            `${line} → ${to}：${to} 曾被移出这里，合并后以这一条的角色重新成为这里的成员；${to} 已移出的那条不再属于任何账户（平台审计记下它原来属于谁）`,
                            `${line} → ${to}: ${to} was removed from here, and after the merge is a member here again with this membership's role; ${to}'s removed one no longer belongs to any account (the platform audit records whose it was)`,
                          );
                    }),
                  ]
            }
            confirmLabel={t('确认合并', 'Confirm merge')}
            onConfirm={merge}
            testId="user-merge-confirm"
          />
        </>
      )}
    </div>
  );
}
