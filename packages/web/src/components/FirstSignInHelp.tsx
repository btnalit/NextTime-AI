import { useT } from '../lib/i18n.js';
import { Icon } from './kit/icon.js';

/**
 * components/FirstSignInHelp: where a first login and password come from, folded under the sign-in
 * form (docs/console/modules-design-2026-12-24.md 11.3 row 9). Folded for everyone because nothing
 * tells the page before sign-in whether anyone has signed in to this platform yet. It names where
 * the first administrator's temporary password is kept, and never the password itself.
 */
export function FirstSignInHelp() {
  const t = useT();
  return (
    <details className="login-help" data-testid="first-sign-in">
      <summary>
        <Icon name="chevron-right" size="s" />
        {t('第一次登录？', 'First time signing in?')}
      </summary>
      <div className="login-help-body">
        <p>
          <strong>{t('管理员给你开了账户', 'An administrator created your account')}</strong>
          {t(
            '用对方给你的登录名和临时密码登录，登录后先换成你自己的密码。',
            'Sign in with the login and temporary password they gave you, then set a password of your own.',
          )}
        </p>
        <p>
          <strong>{t('平台刚装好', 'The platform was just installed')}</strong>
          {t('登录名是 ', 'The login is ')}
          <code>admin</code>
          {t(
            '，临时密码在主机数据目录的这个文件里，登录后同样要先换密码：',
            '. Its temporary password is in this file under the data directory on the host, and has to be changed right after signing in:',
          )}
          <code className="login-help-path">secrets/setup/initial-admin-password</code>
        </p>
      </div>
    </details>
  );
}
