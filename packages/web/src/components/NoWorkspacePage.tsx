import { useEffect, useRef, useState } from 'react';
import type { WireUser } from '../lib/auth-api.js';
import { useT } from '../lib/i18n.js';
import { useCopy } from './kit/copy-text-button.js';
import { Button } from './ui/Button.js';
import { Card } from './ui/Card.js';

export interface NoWorkspacePageProps {
  readonly user: WireUser;
  readonly onOpenAccount: () => void;
  readonly onLogout: () => void;
}

/**
 * components/NoWorkspacePage: a cookie-authenticated user with zero active workspace memberships
 * (design doc §7.11 "平台管理员在业务工作区没有任何数据权限" — the common case is a platform admin,
 * created via `/api/platform/setup`, who by design starts with no business-workspace access; a
 * regular user can also land here if every membership was removed). No shell, no capability
 * calls — there is no workspace to scope them to.
 *
 * What gets a person out of here is somebody adding them by their login, so the login is on the
 * page to copy (design round 4, page 8 §03). Only the login: the page holds no password.
 */
export function NoWorkspacePage({ user, onOpenAccount, onLogout }: NoWorkspacePageProps) {
  const t = useT();
  const { outcome, copy } = useCopy();
  // A console on plain http has no clipboard to write to: the login is selected instead, and the
  // line saying so stays, since following it takes longer than the button's own word is up.
  const loginText = useRef<HTMLElement>(null);
  const [selectedInstead, setSelectedInstead] = useState(false);
  useEffect(() => {
    if (outcome === null) return;
    setSelectedInstead(outcome === 'refused');
    if (outcome === 'refused' && loginText.current) {
      document.getSelection()?.selectAllChildren(loginText.current);
    }
  }, [outcome]);
  return (
    <main className="login-screen">
      <Card className="login-card" padded={false}>
        <div className="stack">
          <div className="login-brand">
            <div className="sidebar-mark" aria-hidden>
              N
            </div>
            <div>
              <h1 className="login-title">{t('你还不属于任何工作区', 'No workspace yet')}</h1>
              <p className="login-subtitle">
                {t(`已登录为 ${user.displayName}`, `Signed in as ${user.displayName}`)}
              </p>
            </div>
          </div>

          <p className="login-text">
            {t(
              '把你的登录名发给工作区所有者或平台管理员，请对方把你加进去。加好后刷新这一页，就能开始使用。',
              'Send your login to a workspace owner or a platform administrator and ask to be added. Once you are, reload this page to start.',
            )}
          </p>

          <div className="login-identity">
            <span className="text-3">{t('登录名', 'Login')}</span>
            <code ref={loginText} data-testid="no-workspace-login">
              {user.login}
            </code>
          </div>
          <Button
            icon={outcome === 'copied' ? 'check' : 'copy'}
            onClick={() => void copy(user.login)}
            data-testid="copy-login"
          >
            {outcome === 'copied' ? t('已复制', 'Copied') : t('复制我的登录名', 'Copy my login')}
          </Button>
          <output className={selectedInstead ? 'field-hint' : 'visually-hidden'}>
            {selectedInstead
              ? t(
                  '浏览器不允许自动复制。登录名已经选中，按 Ctrl+C（Mac 上是 ⌘C）或长按复制。',
                  'The browser refused to copy. The login is selected: press Ctrl+C (⌘C on a Mac), or press and hold, to copy it.',
                )
              : outcome === 'copied'
                ? t('已复制登录名', 'Login copied')
                : ''}
          </output>

          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={onOpenAccount}>
              {t('账户设置', 'Account settings')}
            </Button>
            <Button variant="secondary" icon="logout" onClick={onLogout}>
              {t('登出', 'Sign out')}
            </Button>
          </div>
        </div>
      </Card>
    </main>
  );
}
