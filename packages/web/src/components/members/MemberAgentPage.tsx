import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import { AgentProfileEditor } from '../AgentProfilePage.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Notice } from '../kit/notice.js';
import { PageHeader } from '../kit/page-header.js';
import { RouteLink } from '../kit/route-link.js';
import { SkeletonRows } from '../kit/skeleton.js';

export interface MemberAgentPageProps {
  readonly http: CapabilityCaller;
  readonly principalId: string;
}

/**
 * components/members/MemberAgentPage (`#/govern/members/<id>/agent`): an owner viewing and
 * changing another member's entry agent. Console redesign batch 5 (refactor plan §4.2, 「所有者改
 * 别人的智能体配置从「我的智能体」的下拉框移到「成员」页的成员详情里，表单组件复用」): the picker
 * that sat in 我的智能体's header is gone; the way in is the member's own drawer in 成员
 * (its 「智能体」 section), and the form is `AgentProfileEditor`, the one 我的智能体 renders.
 *
 * The route is an owner's (`lib/route-access`: the kernel lets only an owner read or set a
 * different principal's profile). It reads the roster to name the member and to say plainly when
 * the address names no one here, a service credential (which has no entry agent), or a disabled
 * member — rather than a form that would only be refused.
 */
export function MemberAgentPage({ http, principalId }: MemberAgentPageProps) {
  const t = useT();
  const { principalId: ownPrincipalId } = useWorkspaceIdentity(http);
  const can = useRoleCan(http);
  const canOpen = useCanOpen();
  // The route is an owner's; the roster is still read only once the role says it may be.
  const principals = useCapabilityList<PrincipalRow>(
    http,
    'list_principals',
    {},
    { autoLoadAll: true, enabled: can('list_principals') === true },
  );
  const member =
    principals.state.status === 'ready'
      ? (principals.state.data.items.find((row) => row.id === principalId) ?? null)
      : undefined;
  const name = member?.displayName ?? null;
  const [group, membersCrumb] = breadcrumbFor('members', t);

  return (
    <div className="page">
      <PageHeader
        breadcrumb={[
          ...(group !== undefined ? [group] : []),
          ...(membersCrumb !== undefined
            ? [
                canOpen(hrefs.members()) !== false
                  ? { ...membersCrumb, href: hrefs.members() }
                  : membersCrumb,
              ]
            : []),
          ...(name !== null
            ? [
                canOpen(hrefs.members(principalId)) !== false
                  ? { label: name, href: hrefs.members(principalId) }
                  : { label: name },
              ]
            : []),
          { label: t('智能体', 'Agent') },
        ]}
        title={
          name !== null
            ? t(`${name} 的智能体`, `${name}’s agent`)
            : t('成员的智能体', 'Member’s agent')
        }
        description={t(
          '这位成员的入口智能体：模型、Skill、已接入系统、提示词附加。',
          'This member’s entry agent: model, Skills, connected systems, prompt addendum.',
        )}
        more={t(
          '保存后从这位成员的下一轮对话起生效；它能做的不会超过工作区策略和这位成员自己的授权。',
          'A save applies from their next turn; it never goes past the workspace policy or their own grants.',
        )}
        actions={
          <RouteLink
            href={hrefs.members(principalId)}
            whenRefused="hide"
            className="link-inline"
            testId="member-agent-back"
          >
            {t('回到这位成员', 'Back to this member')}
          </RouteLink>
        }
      />
      {principals.state.status === 'loading' ? (
        <SkeletonRows count={3} label={t('正在读取成员…', 'Loading the member…')} />
      ) : principals.state.status === 'error' ? (
        <ErrorBanner
          error={principals.state.error}
          title={t('读不到成员', 'Could not load the members')}
          onRetry={() => void principals.reload()}
          testId="member-agent-members-error"
        />
      ) : member === null || member === undefined ? (
        <EmptyState
          title={t('这个工作区里没有这个成员', 'No such member in this workspace')}
          body={t(
            '链接里的成员可能属于别的工作区，或者链接不完整。',
            'The member in the link may belong to another workspace, or the link is incomplete.',
          )}
          testId="member-agent-missing"
        />
      ) : member.kind !== 'human' ? (
        <EmptyState
          title={t('服务凭证没有入口智能体', 'A service credential has no entry agent')}
          body={t(
            '只有人在对话里用入口智能体；服务凭证按自己的授权直接调用能力。',
            'Only people talk to an entry agent; a service credential calls capabilities on its own grants.',
          )}
          testId="member-agent-not-human"
        />
      ) : member.disabledAt ? (
        <EmptyState
          title={t('这位成员已移出工作区', 'This member was removed')}
          body={t(
            '移出的成员进不了这个工作区，也不会再用到这个智能体。',
            'A removed member cannot enter this workspace, so this agent is not used any more.',
          )}
          testId="member-agent-disabled"
        />
      ) : (
        <>
          {ownPrincipalId === principalId ? (
            <Notice testId="member-agent-self">
              {t('这是你自己的智能体，也可以在', 'This is your own agent; it is also under')}{' '}
              <RouteLink href={hrefs.agent()} className="link-inline">
                {t('设置 · 我的智能体', 'Settings · My Agent')}
              </RouteLink>
              {t('里修改。', '.')}
            </Notice>
          ) : null}
          <AgentProfileEditor http={http} principalId={principalId} />
        </>
      )}
    </div>
  );
}
