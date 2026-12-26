import { type FormEvent, useEffect, useRef, useState } from 'react';
import { type WireUser, changePassword } from '../lib/auth-api.js';
import { HttpError } from '../lib/http-client.js';
import { useT } from '../lib/i18n.js';
import { passwordLengthHint, passwordLengthProblem } from '../lib/password-rule.js';
import { StillNeeded } from './kit/still-needed.js';
import { Button } from './ui/Button.js';
import { Card } from './ui/Card.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { Field, Input } from './ui/Field.js';

export interface ChangePasswordPageProps {
  readonly user: WireUser;
  readonly onChanged: (user: WireUser) => void;
  readonly onLogout: () => void;
  /** Injectable `fetch` for tests — see `lib/auth-api.ts`'s own module doc comment. */
  readonly fetchImpl?: typeof fetch;
}

/**
 * components/ChangePasswordPage: the forced password change (design doc §7.11; S4.1) — rendered
 * by `App.tsx` whenever `user.mustChangePassword` is true (a temporary password an admin set),
 * covering every workspace capability with 403 `password_change_required` until this clears it
 * (`resolve-caller.ts` `PasswordChangeRequiredError`). The only two actions available are
 * changing the password and signing out — no shell, no route navigation, until it succeeds.
 */
export function ChangePasswordPage({
  user,
  onChanged,
  onLogout,
  fetchImpl,
}: ChangePasswordPageProps) {
  const t = useT();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  // As on the sign-in page: the disabled fields dropped the focus, so a refusal puts it back on the
  // password to change, selected.
  const currentInput = useRef<HTMLInputElement>(null);
  const newInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (error === null) return;
    const weak = error instanceof HttpError && error.code === 'weak_password';
    const input = weak ? newInput.current : currentInput.current;
    input?.focus();
    input?.select();
  }, [error]);

  const passwordsMismatch = confirmPassword.length > 0 && newPassword !== confirmPassword;
  const lengthProblem = passwordLengthProblem(newPassword, t);
  // Audit P1-2: what still blocks 更改密码, said next to it instead of a silently grey button.
  const missing = [
    currentPassword ? null : t('当前密码', 'current password'),
    newPassword ? null : t('新密码', 'new password'),
    confirmPassword ? null : t('确认新密码', 'password confirmation'),
  ].filter((item): item is string => item !== null);
  const canSubmit =
    currentPassword &&
    newPassword &&
    lengthProblem === null &&
    newPassword === confirmPassword &&
    !submitting;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await changePassword({ currentPassword, newPassword }, fetchImpl);
      // Success: the parent moves on (`onChanged` → open the workspace session); stay in the
      // submitting state and clear the fields so a second click cannot re-submit the old
      // current password (which is now wrong) while that hand-off is in flight.
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      onChanged(result.user);
    } catch (err) {
      setError(err);
      setSubmitting(false);
    }
  }

  const currentPasswordWrong =
    error instanceof HttpError &&
    error.kind === 'capability_error' &&
    error.code === 'bad_credentials';

  return (
    <main className="login-screen">
      <Card className="login-card" padded={false}>
        <form className="stack" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <div className="login-brand">
            <div className="sidebar-mark" aria-hidden>
              N
            </div>
            <div>
              <h1 className="login-title" data-testid="change-password-title">
                {t('需要更改密码', 'Password change required')}
              </h1>
              <p className="login-subtitle">
                {t(
                  `${user.displayName}（${user.login}）正在使用临时密码，请先设置自己的新密码。`,
                  `${user.displayName} (${user.login}) is using a temporary password — set your own new password to continue.`,
                )}
              </p>
            </div>
          </div>

          <Field
            id="cp-current-password"
            label={t('当前密码', 'Current password')}
            required
            error={
              currentPasswordWrong ? t('当前密码不正确', 'Current password is incorrect') : null
            }
          >
            <Input
              ref={currentInput}
              id="cp-current-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              disabled={submitting}
              invalid={currentPasswordWrong}
            />
          </Field>

          <Field
            id="cp-new-password"
            label={t('新密码', 'New password')}
            required
            hint={passwordLengthHint(t)}
            error={lengthProblem}
          >
            <Input
              ref={newInput}
              id="cp-new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              disabled={submitting}
              invalid={lengthProblem !== null}
            />
          </Field>

          <Field
            id="cp-confirm-password"
            label={t('确认新密码', 'Confirm new password')}
            required
            error={passwordsMismatch ? t('两次输入的密码不一致', 'Passwords do not match') : null}
          >
            <Input
              id="cp-confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              disabled={submitting}
              invalid={passwordsMismatch}
            />
          </Field>

          {error !== null && !currentPasswordWrong ? (
            <ErrorBanner error={error} title={t('无法更改密码', 'Could not change password')} />
          ) : null}

          <Button
            type="submit"
            variant="primary"
            loading={submitting}
            disabled={!canSubmit}
            data-testid="change-password-submit"
          >
            {t('更改密码', 'Change password')}
          </Button>
          <StillNeeded items={missing} hidden={submitting} testId="change-password-missing" />

          <div className="row" style={{ justifyContent: 'center' }}>
            <Button
              type="button"
              variant="ghost"
              size="s"
              icon="logout"
              onClick={onLogout}
              disabled={submitting}
            >
              {t('登出', 'Sign out')}
            </Button>
          </div>
        </form>
      </Card>
    </main>
  );
}
