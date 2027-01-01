import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { MeResult } from '../../lib/auth-api.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { PasswordCard } from '../AccountPage.js';
import { BindApiKeyForm } from '../BindApiKeyForm.js';
import { HandlesList } from '../handles/HandlesList.js';
import { Button } from '../kit/button.js';
import { PageHeader } from '../kit/page-header.js';
import { SettingsDisclosureRow, SettingsRow, SettingsSection } from './settings-layout.js';

export interface SettingsSecurityPageProps {
  readonly authMode: 'apiKey' | 'cookie';
  readonly onLogout: () => void;
  /** Cookie mode: binding another API key into this account refreshes the session's memberships.
   *  The row renders only when this is wired. */
  readonly onBound?: (result: MeResult) => void;
  /** With a workspace in scope: the Handles acting for the reader there. */
  readonly http?: CapabilityCaller;
  readonly fetchImpl?: typeof fetch;
}

/**
 * components/settings/SettingsSecurityPage: 设置 · 安全 (`#/settings/security`, console redesign
 * batch 2, refactor plan §4.3) — how the reader signs in and what acts for them: the password
 * (`POST /api/auth/password`), binding an older API key (`POST /api/auth/bind-api-key`), the
 * Handles issued for them (`list_handles` / `revoke_handle`, `handles/HandlesList` unchanged), and
 * signing out of this browser. The two forms are 我的账户's own, opened from their rows.
 */
export function SettingsSecurityPage({
  authMode,
  onLogout,
  onBound,
  http,
  fetchImpl,
}: SettingsSecurityPageProps) {
  const t = useT();
  const cookie = authMode === 'cookie';
  return (
    <div className="page settings-page">
      <PageHeader breadcrumb={breadcrumbFor('security', t)} title={t('安全', 'Security')} />
      {cookie ? (
        <SettingsSection title={t('登录', 'Sign-in')} testId="settings-sign-in">
          <SettingsDisclosureRow
            label={t('密码', 'Password')}
            description={t('改密码要先输入当前密码。', 'Changing it needs the current password.')}
            openLabel={t('修改密码', 'Change password')}
            testId="settings-password"
          >
            <PasswordCard bare fetchImpl={fetchImpl} />
          </SettingsDisclosureRow>
          {onBound ? (
            <SettingsDisclosureRow
              label={t('绑定 API key', 'Bind an API key')}
              description={t(
                '把以前用的 API key 绑到这个账户，之后统一用密码登录。',
                'Bind an API key you used before to this account, then sign in with your password.',
              )}
              openLabel={t('绑定…', 'Bind…')}
              testId="settings-bind-api-key"
            >
              <BindApiKeyForm bare onBound={onBound} fetchImpl={fetchImpl} />
            </SettingsDisclosureRow>
          ) : null}
        </SettingsSection>
      ) : null}
      {http ? <HandlesSection http={http} /> : null}
      <SettingsSection title={t('这台浏览器', 'This browser')} testId="settings-this-browser">
        <SettingsRow
          label={cookie ? t('登出', 'Sign out') : t('清除密钥', 'Forget key')}
          description={
            cookie
              ? t(
                  '结束这台浏览器上的会话，未发出的草稿会清空。',
                  'Ends the session in this browser; unsent drafts are cleared.',
                )
              : t(
                  '从这台浏览器移除 API key，未发出的草稿会清空。',
                  'Removes the API key from this browser; unsent drafts are cleared.',
                )
          }
          control={
            <Button variant="secondary" onClick={onLogout} data-testid="settings-sign-out">
              {cookie ? t('登出', 'Sign out') : t('清除密钥', 'Forget key')}
            </Button>
          }
        />
      </SettingsSection>
    </div>
  );
}

/** Legacy 168: every role may list the Handles acting for it (an auditor too) — held until the role
 *  is known not to, as 我的账户 did. */
function HandlesSection({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const can = useRoleCan(http);
  if (can('list_handles') === false) return null;
  return (
    <SettingsSection
      title={t('会话凭证', 'Session credentials')}
      description={t(
        '代表你在这个工作区里做事的凭证，包括你签发给 Claude Code 的。撤销后立即失效。',
        'Credentials acting for you in this workspace, including the ones you issued to Claude Code. Revoking one ends it at once.',
      )}
      testId="settings-handles"
    >
      <div className="settings-row">
        <HandlesList http={http} scope="self" />
      </div>
    </SettingsSection>
  );
}
