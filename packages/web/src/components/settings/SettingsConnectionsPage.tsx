import type { AvailableGateInstanceWire, GateHostTokenWire } from '@nexttime/shared';
import { useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import { IssueOwnHandleSection } from '../account/IssueOwnHandleSection.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { PageHeader } from '../kit/page-header.js';
import { RouteLink } from '../kit/route-link.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { GateCredentialEntry } from '../platform/GateCredentialEntry.js';
import { WorkspaceContext, useWorkspaceName } from './WorkspaceContext.js';
import { SettingsRow, SettingsSection } from './settings-layout.js';

export interface SettingsConnectionsPageProps {
  readonly http: CapabilityCaller;
}

/**
 * components/settings/SettingsConnectionsPage: 设置 · 连接 (`#/settings/connections`, console
 * redesign batch 2, refactor plan §4.3) — where a person connects their own account on each system
 * this workspace uses, and (an owner) issues a Handle for their own Claude Code / MCP client.
 *
 * Closes 3.3's gap — a member could not find 「录入我的凭证」, which sat inside 系统与授权's platform
 * list. The entry itself is that one, unchanged (`platform/GateCredentialEntry`): the console asks
 * the kernel for a 5-minute token and the browser posts the credential straight to the gate host;
 * the kernel never sees it and nothing keeps it. 系统与授权 keeps its own entry too.
 *
 * The page needs a workspace (the shell does not offer it without one) and a role that enters a
 * credential — not an auditor (`lib/route-access`).
 */
export function SettingsConnectionsPage({ http }: SettingsConnectionsPageProps) {
  const t = useT();
  const can = useRoleCan(http);
  const workspaceName = useWorkspaceName(http);
  return (
    <div className="page settings-page">
      <PageHeader
        breadcrumb={breadcrumbFor('connections', t)}
        title={t('连接', 'Connections')}
        description={
          workspaceName !== null
            ? t(
                `「${workspaceName}」接入的系统，有的按成员各自的账户执行，有的用平台配置的共享凭证或门自己的凭证；按成员账户执行的，在这里录入你自己的。`,
                `Some systems ${workspaceName} is connected to run on each member’s own account, others on a credential the platform shares or the gate’s own; for the first kind, enter yours here.`,
              )
            : undefined
        }
        actions={<WorkspaceContext http={http} />}
      />
      {can('issue_gate_credential_token') === null ? (
        <SkeletonRows
          count={3}
          label={t('正在读取…', 'Loading…')}
          testId="settings-connections-loading"
        />
      ) : null}
      {can('issue_gate_credential_token') === true ? <MyAccountsSection http={http} /> : null}
      {can('issue_handle') === true ? <ClaudeCodeSection http={http} /> : null}
    </div>
  );
}

/** 我在各系统上的账户: every system this workspace enabled from the platform that runs on each
 *  member's own account (legacy 1025: `credentialMode` `connected_account`), each with the reader's
 *  own credential entry. One on a shared platform credential, or a packaged gate's, takes nothing
 *  from them, and the kernel refuses its token (`credential_mode_mismatch`): not listed. */
function MyAccountsSection({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const canOpen = useCanOpen(http);
  const can = useRoleCan(http);
  const available = useCapabilityList<AvailableGateInstanceWire>(
    http,
    'list_available_gate_instances',
    {},
    { enabled: can('list_available_gate_instances') === true },
  );
  const linked =
    available.state.status === 'ready'
      ? available.state.data.items.filter((row) => row.gatekeeperId !== null)
      : [];
  const rows = linked.filter((row) => row.credentialMode === 'connected_account');
  return (
    <SettingsSection
      title={t('我在各系统上的账户', 'My accounts on each system')}
      description={t(
        '凭证由浏览器直接交给门宿主，NextTime 内核和智能体都拿不到，保存后也不会再显示。',
        'Your browser hands the credential straight to the gate host: neither the NextTime kernel nor any agent ever sees it, and it is not shown again once saved.',
      )}
      testId="settings-my-accounts"
    >
      {available.state.status === 'loading' ? (
        <div className="settings-row">
          <SkeletonRows count={2} label={t('正在读取系统…', 'Loading systems…')} />
        </div>
      ) : available.state.status === 'error' ? (
        <div className="settings-row">
          <ErrorBanner
            error={available.state.error}
            title={t('读不到这个工作区接入的系统', 'Could not read the systems here')}
            onRetry={() => void available.reload()}
          />
        </div>
      ) : rows.length === 0 && linked.length > 0 ? (
        <p
          className="settings-empty settings-row-description"
          data-testid="settings-no-member-credentials"
        >
          {t(
            '这个工作区接入的系统都用平台配置的共享凭证或门自己的凭证，没有要你录入的。',
            'Every system this workspace uses runs on a credential the platform shares or the gate’s own, so there is nothing for you to enter.',
          )}
        </p>
      ) : rows.length === 0 ? (
        <p className="settings-empty settings-row-description" data-testid="settings-no-systems">
          {t(
            '这个工作区还没有从平台启用系统，所以还没有要你录入凭证的地方。',
            'This workspace has not enabled a system from the platform yet, so there is nothing to enter a credential for.',
          )}{' '}
          {canOpen(hrefs.systems()) !== false ? (
            <RouteLink href={hrefs.systems()} className="link-inline">
              {t('去系统与授权', 'Go to Systems & access')}
            </RouteLink>
          ) : null}
        </p>
      ) : (
        rows.map((row) => <SystemAccountRow key={row.gateId} http={http} row={row} />)
      )}
    </SettingsSection>
  );
}

function SystemAccountRow({
  http,
  row,
}: {
  readonly http: CapabilityCaller;
  readonly row: AvailableGateInstanceWire;
}) {
  const t = useT();
  const platformEnabled = row.status === 'enabled';
  return (
    <SettingsRow
      label={row.displayName}
      description={
        platformEnabled
          ? t(
              '这个系统按成员各自的账户执行：智能体在这里用你的账户做事，没录入前它在这里的动作会失败。',
              'This system runs on each member’s own account: your agent acts here on yours, and its actions here fail until you enter it.',
            )
          : t(
              '平台已停用这个系统，现在不能录入。',
              'The platform has turned this system off, so nothing can be entered now.',
            )
      }
      testId={`settings-system-${row.gateId}`}
    >
      {platformEnabled ? (
        <GateCredentialEntry
          requestToken={() =>
            http.call<GateHostTokenWire>('issue_gate_credential_token', { gateId: row.gateId })
          }
          tokenButtonLabel={t('录入我的凭证', 'Enter my credential')}
        />
      ) : null}
    </SettingsRow>
  );
}

/** 接 Claude Code / MCP: an owner issues a Handle for their own client (`issue_handle` is
 *  owner-only); the Handles issued are listed, and revoked, under 安全. */
function ClaudeCodeSection({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const [issued, setIssued] = useState(0);
  return (
    <SettingsSection
      title={t('接 Claude Code / MCP', 'Connect Claude Code / MCP')}
      description={
        <>
          {t(
            '签发一个会话凭证，让你电脑上的 Claude Code 通过 MCP 以你的身份访问这个工作区。凭证只显示一次。',
            'Issue a Handle so Claude Code on your computer reaches this workspace as you, over MCP. It is shown once.',
          )}{' '}
          <RouteLink href={hrefs.security()} className="link-inline">
            {issued > 0
              ? t('在「安全」里查看刚签发的', 'See it under Security')
              : t(
                  '已签发的在「安全」里查看和撤销',
                  'Issued ones are listed and revoked under Security',
                )}
          </RouteLink>
        </>
      }
      testId="settings-claude-code"
    >
      <div className="settings-row">
        <IssueOwnHandleSection http={http} onIssued={() => setIssued((count) => count + 1)} />
      </div>
    </SettingsSection>
  );
}
