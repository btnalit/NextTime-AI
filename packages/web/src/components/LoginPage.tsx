import { type FormEvent, useEffect, useRef, useState } from 'react';
import { type SessionResult, login as apiLogin } from '../lib/auth-api.js';
import { HttpError } from '../lib/http-client.js';
import { type Translate, useT } from '../lib/i18n.js';
import { ApiKeyLoginDetails } from './ApiKeyLoginDetails.js';
import { FirstSignInHelp } from './FirstSignInHelp.js';
import { Icon } from './kit/icon.js';
import { Notice } from './kit/notice.js';
import { Button } from './ui/Button.js';
import { Card } from './ui/Card.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { Field, Input } from './ui/Field.js';

/**
 * components/LoginPage: the console sign-in screen (design doc §7.11; S4.1). The primary form is
 * login name + password (`POST /api/auth/login`, self-contained — this component owns the fetch,
 * unlike the API-key path below); a collapsed `<details>` (`ApiKeyLoginDetails`) holds the
 * pre-S4.1 API-key form, whose multi-step WS connect + authenticate is still owned by `App.tsx`
 * (`onApiKeyLogin`/`apiKeyPending`/`apiKeyError`).
 */
export interface LoginPageProps {
  readonly onApiKeyLogin: (apiKey: string) => void;
  readonly apiKeyPending: boolean;
  readonly apiKeyError: unknown | null;
  readonly onLoggedIn: (result: SessionResult) => void;
  /** Injectable `fetch` for tests — see `lib/auth-api.ts`'s own module doc comment. */
  readonly fetchImpl?: typeof fetch;
  /** Legacy 658: the console came back here because the kernel stopped taking its session
   *  (`PreSessionState` `login.reason`); the page says so above the form. */
  readonly reason?: 'sessionExpired' | 'keyInvalid';
}

interface Refusal {
  readonly title: string;
  readonly body?: string;
}

/**
 * Kernel wire code → what this page says when a sign-in is turned down (§7.11). Anything else falls
 * back to the shared copy via `ErrorBanner`.
 *
 * `bad_credentials` and `locked` share one text, and nothing on the page tells them apart: a person
 * who is not signed in must not learn from it which accounts exist (design round 4, page 8 §03). So
 * it is worded to be true of both, and says what to do about a lock without saying there is one.
 */
function refusalOf(err: unknown, t: Translate): Refusal | null {
  if (!(err instanceof HttpError) || err.kind !== 'capability_error') return null;
  switch (err.code) {
    case 'bad_credentials':
    case 'locked':
      return {
        title: t(
          '登录名或密码不正确，或账户暂时锁定',
          'Wrong login or password, or the account is locked for now',
        ),
        body: t(
          '请核对后再试。连续输错多次会锁定几分钟，期间密码对了也登不上；忘了密码请平台管理员重置。',
          'Check both and try again. Several wrong tries in a row lock an account for a few minutes, even for the right password. If you forgot it, ask a platform administrator to reset it.',
        ),
      };
    case 'disabled':
      return {
        title: t('此账户已停用', 'This account is disabled'),
        body: t(
          '要恢复使用，请联系平台管理员。',
          'To use it again, contact a platform administrator.',
        ),
      };
    case 'sessions_unavailable':
      return {
        title: t(
          '控制台会话尚未配置签名密钥，暂时无法使用密码登录',
          'The console has no session signing key yet, so password sign-in is unavailable',
        ),
        body: t('请联系平台管理员。', 'Contact a platform administrator.'),
      };
    default:
      return null;
  }
}

export function LoginPage({
  onApiKeyLogin,
  apiKeyPending,
  apiKeyError,
  onLoggedIn,
  fetchImpl,
  reason,
}: LoginPageProps) {
  const t = useT();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // The last refusal stays up while the next try is on its way, so the form does not jump; `tries`
  // remounts it when that one is turned down too, for a screen reader to hear it again.
  const [error, setError] = useState<unknown | null>(null);
  const [tries, setTries] = useState(0);
  // The fields are disabled while the answer is awaited, which drops the focus. A sign-in that was
  // turned down puts it back on the password, selected, so the next try is typed straight away.
  const passwordInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (error === null) return;
    passwordInput.current?.focus();
    passwordInput.current?.select();
  }, [error]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmedLogin = login.trim();
    if (!trimmedLogin || !password || submitting) return;
    setSubmitting(true);
    try {
      const result = await apiLogin({ login: trimmedLogin, password }, fetchImpl);
      onLoggedIn(result);
    } catch (err) {
      setError(err);
      setTries((n) => n + 1);
    } finally {
      setSubmitting(false);
    }
  }

  const refusal = refusalOf(error, t);

  return (
    <main className="login-screen">
      <Card className="login-card" padded={false}>
        <form className="stack" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <div className="login-brand">
            <div className="sidebar-mark" aria-hidden>
              N
            </div>
            <div>
              <h1 className="login-title">NextTime AI</h1>
              <p className="login-subtitle">
                {t('登录工作区控制台', 'Sign in to the workspace console')}
              </p>
            </div>
          </div>

          {reason ? (
            <Notice tone="warn" icon={<Icon name="alert" size="s" />} testId="login-reason">
              <strong>
                {reason === 'keyInvalid'
                  ? t('API key 已失效', 'The API key no longer works')
                  : t('会话已过期', 'Your session expired')}
              </strong>
              <p>
                {reason === 'keyInvalid'
                  ? t(
                      '平台不再接受这把 key（已撤销或已过期）。用有效的 key 或密码重新登录；还没提交的内容（对话里没发出的文字，Skill、流程、目标计划里没保存的修改），用同一身份登录后回到原处就能找回。',
                      'The platform no longer accepts this key (revoked or expired). Sign in again with a valid key or your password; what you had not submitted (unsent chat text, unsaved changes to a Skill, a Procedure or a goal plan) comes back when you sign in as the same identity and return to it.',
                    )
                  : t(
                      '登录已过期或被撤销，请重新登录。还没提交的内容（对话里没发出的文字，Skill、流程、目标计划里没保存的修改），用同一账户登录后回到原处就能找回。',
                      'Your sign-in expired or was revoked. Sign in again; what you had not submitted (unsent chat text, unsaved changes to a Skill, a Procedure or a goal plan) comes back when you sign in to the same account and return to it.',
                    )}
              </p>
            </Notice>
          ) : null}

          {/* Above the fields: focus is back on the password, and a phone's keyboard covers what is
              under it. */}
          {refusal ? (
            <div role="alert" key={tries}>
              <Notice tone="danger" icon={<Icon name="alert" size="s" />} testId="login-refused">
                <strong>{refusal.title}</strong>
                {refusal.body ? <p>{refusal.body}</p> : null}
              </Notice>
            </div>
          ) : error !== null ? (
            <ErrorBanner key={tries} error={error} title={t('无法登录', 'Could not sign in')} />
          ) : null}

          <Field id="login-name" label={t('登录名', 'Login')} required>
            <Input
              id="login-name"
              name="login"
              autoComplete="username"
              value={login}
              onChange={(event) => setLogin(event.target.value)}
              disabled={submitting}
            />
          </Field>

          <Field id="login-password" label={t('密码', 'Password')} required>
            <Input
              ref={passwordInput}
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={submitting}
            />
          </Field>

          {/* ux-lint-allow-disabled: the two fields of a sign-in form; their emptiness is the reason. */}
          <Button
            type="submit"
            variant="primary"
            loading={submitting}
            disabled={!login.trim() || !password}
            data-testid="login-submit"
          >
            {t('登录', 'Log in')}
          </Button>
        </form>

        <FirstSignInHelp />

        <ApiKeyLoginDetails
          onLogin={onApiKeyLogin}
          pending={apiKeyPending}
          error={apiKeyError}
          footerExtra={t(
            '用 key 登录后可在「设置 · 账户」设置密码，之后用密码登录。',
            'Once signed in with a key you can set a password under Settings · Account and use that from then on.',
          )}
          defaultOpen={reason === 'keyInvalid'}
        />
      </Card>
    </main>
  );
}
