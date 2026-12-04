import type { SessionResult, WireMembership, WireUser } from '../../lib/auth-api.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { workspaceNameWithPurpose } from '../../lib/labels.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { ClaimPasswordCard, ClaimPasswordCardForCaller, DisplayNameCard } from '../AccountPage.js';
import { Button } from '../kit/button.js';
import { PageHeader } from '../kit/page-header.js';
import { StatusChip } from '../kit/status-chip.js';
import { useShellActions } from '../shell/shell-actions.js';
import { SettingsRow, SettingsSection } from './settings-layout.js';

export interface SettingsAccountPageProps {
  /** `null` for an API-key session: no platform user behind the key, so the page offers the claim
   *  form (a login and password for the key's own identity) instead of a profile. */
  readonly user: WireUser | null;
  readonly memberships: readonly WireMembership[];
  readonly selectedWorkspaceId?: string | null;
  readonly onUserChanged: (user: WireUser) => void;
  readonly apiKey?: string;
  readonly onClaimed?: (result: SessionResult) => void;
  /** With a workspace in scope: the claim form starts from the key's member name there. */
  readonly http?: CapabilityCaller;
  readonly fetchImpl?: typeof fetch;
}

/**
 * components/settings/SettingsAccountPage: 设置 · 账户 (`#/settings/account`, console redesign batch
 * 2, refactor plan §4.3) — who the reader is: their display name (`PATCH /api/auth/me`), login and
 * platform role (both read-only), and the workspaces they belong to, each with its role and a way
 * to switch to it. An API-key session sets a password here to sign in with one
 * (`POST /api/auth/claim`). The forms are 我的账户's own (`AccountPage`), unchanged.
 */
export function SettingsAccountPage({
  user,
  memberships,
  selectedWorkspaceId,
  onUserChanged,
  apiKey,
  onClaimed,
  http,
  fetchImpl,
}: SettingsAccountPageProps) {
  const t = useT();
  const header = (
    <PageHeader
      breadcrumb={breadcrumbFor('account', t)}
      title={t('账户', 'Account')}
      description={user?.login}
    />
  );

  if (user === null) {
    return (
      <div className="page settings-page">
        {header}
        <SettingsSection
          title={t('设置密码以启用密码登录', 'Set a password to enable password login')}
          description={t(
            '你现在用 API key 登录。给这把 key 的身份设一个登录名和密码，之后就能用密码登录，key 也会归到这个账户下。',
            'You are signed in with an API key. Give its identity a login and password to sign in with those from now on; the key then belongs to that account.',
          )}
          testId="settings-claim"
        >
          <div className="settings-row">
            {http ? (
              <ClaimPasswordCardForCaller
                bare
                http={http}
                apiKey={apiKey}
                onClaimed={onClaimed}
                fetchImpl={fetchImpl}
              />
            ) : (
              <ClaimPasswordCard bare apiKey={apiKey} onClaimed={onClaimed} fetchImpl={fetchImpl} />
            )}
          </div>
        </SettingsSection>
      </div>
    );
  }

  return (
    <div className="page settings-page">
      {header}
      <SettingsSection title={t('个人资料', 'Profile')} testId="settings-profile">
        <SettingsRow
          label={t('显示名', 'Display name')}
          description={t(
            '别人在审批、审计和成员列表里看到的名字。',
            'The name others see in approvals, the audit log and member lists.',
          )}
          testId="settings-display-name"
        >
          <DisplayNameCard bare user={user} onUserChanged={onUserChanged} fetchImpl={fetchImpl} />
        </SettingsRow>
        <SettingsRow
          label={t('登录名', 'Login')}
          description={t('登录名不能修改。', 'A login cannot be changed.')}
          control={<span className="settings-row-value mono">{user.login}</span>}
        />
        <SettingsRow
          label={t('平台角色', 'Platform role')}
          description={t('由平台管理员分配。', 'Assigned by a platform administrator.')}
          control={
            <span className="settings-row-value" data-testid="settings-platform-role">
              {user.platformRole === 'admin'
                ? t('平台管理员', 'Platform admin')
                : t('平台用户', 'Platform user')}
            </span>
          }
        />
      </SettingsSection>
      <MyWorkspaces memberships={memberships} selectedWorkspaceId={selectedWorkspaceId} />
    </div>
  );
}

/** 我的工作区: each workspace with the reader's role there; the current one says so, any other one
 *  switches to it in place (the shell's own switch — this page stays open). */
function MyWorkspaces({
  memberships,
  selectedWorkspaceId,
}: {
  readonly memberships: readonly WireMembership[];
  readonly selectedWorkspaceId?: string | null;
}) {
  const t = useT();
  const { switchWorkspace } = useShellActions();
  return (
    <SettingsSection
      title={t('我的工作区', 'My workspaces')}
      description={t(
        '加入别的工作区，要由那个工作区的所有者或平台管理员添加你。',
        'To join another workspace, its owner or a platform administrator adds you.',
      )}
      testId="account-memberships"
    >
      {memberships.length === 0 ? (
        <p className="settings-empty settings-row-description">
          {t('你还不属于任何工作区。', 'You are not a member of any workspace.')}
        </p>
      ) : (
        memberships.map((membership) => {
          const name = workspaceNameWithPurpose(
            membership.workspaceName,
            membership.workspacePurpose,
            t,
          );
          const current = membership.workspaceId === selectedWorkspaceId;
          return (
            <SettingsRow
              key={membership.workspaceId}
              label={name}
              description={<StatusChip machine="role" status={membership.role} size="s" />}
              testId={`settings-workspace-${membership.workspaceId}`}
              control={
                current ? (
                  <span className="tag">{t('当前', 'Current')}</span>
                ) : switchWorkspace !== null ? (
                  <Button
                    variant="secondary"
                    onClick={() => switchWorkspace(membership.workspaceId)}
                    aria-label={t(`切换到「${name}」`, `Switch to ${name}`)}
                  >
                    {t('切换到这里', 'Switch here')}
                  </Button>
                ) : undefined
              }
            />
          );
        })
      )}
    </SettingsSection>
  );
}
