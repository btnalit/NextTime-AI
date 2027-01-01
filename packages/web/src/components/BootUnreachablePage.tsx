import { describeError } from '../lib/errors.js';
import { useT } from '../lib/i18n.js';
import { Button } from './kit/button.js';
import { ErrorDetails } from './kit/error-details.js';

export interface BootUnreachablePageProps {
  readonly error: unknown;
  readonly retrying: boolean;
  readonly onRetry: () => void;
  readonly onSignIn: () => void;
}

/**
 * components/BootUnreachablePage (legacy 868): opening the console could not ask the platform who
 * is signed in — the network dropped or changed, or the platform is restarting — even after a few
 * tries. That says nothing about the session, so this is not the sign-in form: it says the
 * platform was not reached, keeps the reader's place (the address is untouched), asks again every ten
 * seconds (`useSessionMachine`, legacy 1249) and offers to try at once. 「去登录」 is there for a reader who wants to sign in anyway.
 */
export function BootUnreachablePage({
  error,
  retrying,
  onRetry,
  onSignIn,
}: BootUnreachablePageProps) {
  const t = useT();
  const described = describeError(error);
  return (
    <main className="login-screen">
      {/* The sign-in pages' card (`ui/Card`'s own markup — a new page imports no legacy `ui`). */}
      <section className="card login-card">
        <div className="card-body stack" role="alert" data-testid="boot-unreachable">
          <div className="login-brand">
            <div className="sidebar-mark" aria-hidden>
              N
            </div>
            <div>
              <h1 className="login-title">{t('连不上平台', 'Cannot reach the platform')}</h1>
              <p className="login-subtitle">
                {t(
                  '打开控制台时没能确认你的登录状态',
                  'Opening the console could not check whether you are signed in',
                )}
              </p>
            </div>
          </div>

          <p>
            {t(
              '可能是平台在升级，或者网络断了。正在每 10 秒重试一次，连上后自动回到你刚才的页面。这不代表你被登出了。',
              'The platform may be upgrading, or the network dropped. It is tried again every 10 seconds, and you return to the page you were on once it answers. This does not mean you were signed out.',
            )}
          </p>
          <ErrorDetails
            code={described.code}
            raw={described.message === '' ? null : described.message}
            testId="boot-unreachable"
          />

          <div className="row-wrap" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={onSignIn} disabled={retrying}>
              {t('去登录', 'Go to sign-in')}
            </Button>
            {/* ux-lint-allow-disabled: the button itself says it is trying again. `aria-disabled`
                keeps the focus on it, so the keyboard can press it again. */}
            <Button
              variant="primary"
              onClick={retrying ? undefined : onRetry}
              aria-disabled={retrying || undefined}
              className="aria-disabled:cursor-default aria-disabled:opacity-55"
              aria-busy={retrying || undefined}
              data-testid="boot-unreachable-retry"
            >
              {retrying ? t('正在重试…', 'Trying again…') : t('立即重试', 'Try again now')}
            </Button>
          </div>
        </div>
      </section>
    </main>
  );
}

/**
 * Legacy 868 (UX on #1504): opening the console, the first read of who is signed in failed and is
 * being tried again (up to 3.5 s). Rather than a blank frame, one calm line says it is connecting —
 * shown only once a try failed, so an ordinary load still shows nothing before the console.
 */
export function BootConnecting() {
  const t = useT();
  return (
    <main className="login-screen">
      <output className="text-3" data-testid="boot-connecting">
        {t('正在连接平台…', 'Connecting to the platform…')}
      </output>
    </main>
  );
}
