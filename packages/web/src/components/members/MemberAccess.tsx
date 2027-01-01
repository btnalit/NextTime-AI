import type { AgentProfileWire, CapabilityGrantWire, PolicyWire } from '@nexttime/shared';
import type { ReactNode } from 'react';
import {
  type CapabilityListResult,
  useCapability,
  useCapabilityList,
} from '../../hooks/useCapability.js';
import type { Resource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { PrincipalRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { roleDescription, roleLabel } from '../../lib/labels.js';
import { capabilityHolders } from '../../lib/role-holders.js';
import { hrefs } from '../../lib/router.js';
import { withSameNameId } from '../../lib/same-name.js';
import { nameOf, useGatekeeperDirectory } from '../approvals/useDirectoryNames.js';
import { Button } from '../kit/button.js';
import { InlineError } from '../kit/inline-error.js';
import { RouteLink } from '../kit/route-link.js';

export interface MemberAccessProps {
  readonly http: CapabilityCaller;
  readonly principal: PrincipalRow;
  /** The reader is a workspace owner: another person's agent settings are an owner's to read. */
  readonly canManage: boolean;
  readonly isSelf: boolean;
  readonly onCompareRoles?: () => void;
}

/**
 * components/members/MemberAccess (console redesign batch 9a, design round 4 page 6 §01 「实际能做
 * 什么」): the four things that together decide what this member can do, one under the other: the
 * role, the systems granted, what is left out of their agent, and what waits for an approval. Put
 * together from the reads there are (`list_grants`, `get_agent_profile`, `list_policies`), each
 * loading and failing on its own line.
 */
export function MemberAccess({
  http,
  principal,
  canManage,
  isSelf,
  onCompareRoles,
}: MemberAccessProps) {
  const t = useT();
  const can = useRoleCan(http);
  const grants = useCapabilityList<CapabilityGrantWire>(
    http,
    'list_grants',
    { principalId: principal.id },
    { autoLoadAll: true, enabled: can('list_grants') === true },
  );
  const policies = useCapabilityList<PolicyWire>(
    http,
    'list_policies',
    {},
    { enabled: can('list_policies') === true },
  );
  // A service credential has no entry agent.
  const showsAgent = principal.kind === 'human' && (canManage || isSelf);

  return (
    <ol className="member-access" data-testid="member-access">
      <Layer
        title={t(`角色：${roleLabel(principal.role, t)}`, `Role: ${roleLabel(principal.role, t)}`)}
      >
        <span>{roleDescription(principal.role, t)}</span>
        {onCompareRoles ? (
          <button
            type="button"
            className="link-inline"
            onClick={onCompareRoles}
            data-testid="member-access-compare"
          >
            {t('和其他角色比较', 'Compare with other roles')}
          </button>
        ) : null}
      </Layer>
      <GrantsLayer http={http} grants={grants} role={principal.role} />
      {showsAgent ? <AgentLayer http={http} principal={principal} isSelf={isSelf} /> : null}
      <ApprovalsLayer principal={principal} policies={policies} />
    </ol>
  );
}

function Layer({
  title,
  children,
  testId,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly testId?: string;
}) {
  return (
    <li className="member-access-layer" data-testid={testId}>
      <span className="member-access-title">{title}</span>
      <span className="member-access-body">{children}</span>
    </li>
  );
}

/** A layer still being read, or that could not be. */
function Unread({
  read,
  what,
}: {
  readonly read: Pick<Resource<unknown>, 'state' | 'reload'>;
  readonly what: string;
}) {
  const t = useT();
  if (read.state.status !== 'error') return <>{t('正在读取…', 'Loading…')}</>;
  return (
    <span className="member-access-failed">
      <span>{what}</span>
      <Button size="s" variant="secondary" onClick={() => void read.reload()}>
        {t('重试', 'Retry')}
      </Button>
      <InlineError error={read.state.error} />
    </span>
  );
}

function GrantsLayer({
  http,
  grants,
  role,
}: {
  readonly http: CapabilityCaller;
  readonly grants: CapabilityListResult<CapabilityGrantWire>;
  readonly role: PrincipalRow['role'];
}) {
  // Strictly read-only (D-07): uses no system, not even its reads, and a grant changes nothing.
  const auditor = role === 'auditor';
  const t = useT();
  const directory = useGatekeeperDirectory(http);
  if (grants.state.status !== 'ready') {
    return (
      <Layer title={t('系统授权', 'Granted systems')} testId="member-access-grants">
        <Unread read={grants} what={t('读不到系统授权', 'Could not read the granted systems')} />
      </Layer>
    );
  }
  const now = Date.now();
  const systems = [
    ...new Set(
      grants.state.data.items
        .filter(
          (grant) =>
            grant.status === 'active' &&
            grant.resourceType === 'gatekeeper' &&
            (grant.expiresAt === null || Date.parse(grant.expiresAt) > now),
        )
        .flatMap((grant) => (grant.resourceId === null ? [] : [grant.resourceId])),
    ),
  ];
  const more = grants.state.data.nextCursor !== undefined;
  return (
    <Layer
      title={
        more
          ? t(`系统授权：至少 ${systems.length} 个`, `Granted systems: at least ${systems.length}`)
          : t(`系统授权：${systems.length} 个`, `Granted systems: ${systems.length}`)
      }
      testId="member-access-grants"
    >
      {auditor ? (
        <span>
          {t(
            '审计员不能用任何系统，授权了也不行；改成别的角色后，授权才起作用。',
            'An auditor uses no system, granted or not; a grant takes effect only with another role.',
          )}
        </span>
      ) : null}
      {auditor && systems.length === 0 ? null : systems.length === 0 ? (
        <span>
          {t(
            '还没有授权任何系统，只能用已接入系统的只读动作。',
            'No system is granted yet: only the reads of connected systems can be used.',
          )}
          {role === 'owner'
            ? t(
                '所有者直接启动的任务例外，不看授权。',
                ' Except for tasks an owner starts directly, which need no grant.',
              )
            : null}
        </span>
      ) : (
        <span className="member-access-systems">
          {systems.map((id) => (
            <RouteLink key={id} href={hrefs.gatekeeper(id)} className="link-inline">
              {withSameNameId(
                nameOf(directory.names, id) ?? t('未命名的系统', 'Unnamed system'),
                id,
                directory.same,
              )}
            </RouteLink>
          ))}
        </span>
      )}
    </Layer>
  );
}

function AgentLayer({
  http,
  principal,
  isSelf,
}: {
  readonly http: CapabilityCaller;
  readonly principal: PrincipalRow;
  readonly isSelf: boolean;
}) {
  const t = useT();
  const profile = useCapability<AgentProfileWire>(http, 'get_agent_profile', {
    principalId: principal.id,
  });
  const link = isSelf ? (
    <RouteLink
      href={hrefs.agent()}
      whenRefused="hide"
      className="link-inline"
      testId="principal-agent-link"
    >
      {t('在「设置 · 我的智能体」里查看和修改', 'View and change it in Settings · My Agent')}
    </RouteLink>
  ) : (
    <RouteLink
      href={hrefs.memberAgent(principal.id)}
      whenRefused="hide"
      className="link-inline"
      testId="principal-agent-link"
    >
      {t('查看和修改这个人的智能体', 'View and change this person’s agent')}
    </RouteLink>
  );
  if (profile.state.status !== 'ready') {
    return (
      <Layer title={t('智能体', 'Agent')} testId="member-access-agent">
        <Unread
          read={profile}
          what={t('读不到智能体配置', 'Could not read the agent’s settings')}
        />
        {link}
      </Layer>
    );
  }
  const { excludedSkills, excludedGatekeepers, excludedWorkerDefinitions, effective } =
    profile.state.data;
  const excluded = [
    { n: excludedSkills.length, zh: ' Skill', en: 'Skill' },
    { n: excludedGatekeepers.length, zh: '系统', en: 'system' },
    { n: excludedWorkerDefinitions.length, zh: ' Worker', en: 'Worker' },
  ]
    .filter(({ n }) => n > 0)
    .map(({ n, zh, en }) => t(`${n} 个${zh}`, `${n} ${en}${n === 1 ? '' : 's'}`));
  return (
    <Layer
      title={
        excluded.length === 0
          ? t('智能体：没有排除能力', 'Agent: nothing left out')
          : t(`智能体：排除了 ${excluded.join('、')}`, `Agent: leaves out ${excluded.join(', ')}`)
      }
      testId="member-access-agent"
    >
      <span>
        {effective.autoApproveLow
          ? t('低影响动作自动批准：开。', 'Low-impact actions approved automatically: on.')
          : t('低影响动作自动批准：关。', 'Low-impact actions approved automatically: off.')}
      </span>
      {link}
    </Layer>
  );
}

function ApprovalsLayer({
  principal,
  policies,
}: {
  readonly principal: PrincipalRow;
  readonly policies: CapabilityListResult<PolicyWire>;
}) {
  const t = useT();
  const approvers = capabilityHolders('approve', t, 'or');
  const mayApprove = principal.role === 'owner' || principal.role === 'operator';
  const decides = !mayApprove
    ? t(
        `不能批准动作；要人批的由${approvers}决定。`,
        `Cannot approve actions; ${approvers} decides.`,
      )
    : principal.kind !== 'human'
      ? // R-17: what no rule could ever approve by itself is a person's to decide.
        t(
          '服务账号不能替人批高影响动作，也不能批不许自动批准的动作。',
          'A service account cannot approve high-impact actions, nor any that may never be approved automatically.',
        )
      : principal.role === 'owner'
        ? t('能批准或驳回所有系统上的动作。', 'Can approve or reject actions on every system.')
        : t(
            '能批准或驳回已授权系统上的动作。',
            'Can approve or reject actions on the systems granted to them.',
          );
  const title = t(
    '审批：高影响动作一定要人批',
    'Approvals: high-impact actions always need a person',
  );
  if (policies.state.status !== 'ready') {
    return (
      <Layer title={title} testId="member-access-approvals">
        <span>{decides}</span>
        <Unread
          read={policies}
          what={t('读不到审批策略', 'Could not read the approval policies')}
        />
      </Layer>
    );
  }
  const always = policies.state.data.items.filter(
    (policy) => policy.autoApprove && policy.autoApproveConsent === 'current',
  ).length;
  return (
    <Layer title={title} testId="member-access-approvals">
      <span>
        {always === 0
          ? t(
              '工作区没有设「总是允许」，中影响动作也都要人批。',
              'The workspace has no “always allow”, so medium-impact actions need a person too.',
            )
          : t(
              `工作区设了 ${always} 条「总是允许」，命中的动作不用再批。`,
              `The workspace has ${always} “always allow” ${always === 1 ? 'rule' : 'rules'}; what they match runs without approval.`,
            )}
      </span>
      <span>{decides}</span>
    </Layer>
  );
}
