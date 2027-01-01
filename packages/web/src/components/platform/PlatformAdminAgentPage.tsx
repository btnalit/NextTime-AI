import type {
  AdminAgentStatusWire,
  AdminAgentStopResultWire,
  AdminAgentTrialWorkspaceWire,
} from '@nexttime/shared';
import { useEffect, useRef, useState } from 'react';
import { invalidateCapability, useCapability } from '../../hooks/useCapability.js';
import { adminAgentRefusalText } from '../../lib/admin-agent.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import { Button, buttonVariants } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { KeyValue } from '../kit/key-value.js';
import { Notice } from '../kit/notice.js';
import { PageHeader } from '../kit/page-header.js';
import { RouteLink } from '../kit/route-link.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { AdminAgentTargetsDialog } from './admin-agent/AdminAgentTargetsDialog.js';

export interface PlatformAdminAgentPageProps {
  readonly http: CapabilityCaller;
  /** Opens 对话 in that trial workspace (switching to it first when it is not the current one):
   *  `open` lands on the reader's latest admin agent Chat there, or a new one; `view` on the list. */
  readonly onOpenChats: (workspaceId: string, mode: 'open' | 'view') => void;
  /** S11 AA4e (`hrefs.platformAdminAgent(id)`): this trial workspace's card is scrolled to and
   *  marked — a chat's 「目标工作区…」, a workspace just created here. */
  readonly focusWorkspaceId?: string;
  /** …and its 选择目标工作区 opens (`hrefs.platformAdminAgent(id, { targets: true })`). */
  readonly openTargets?: boolean;
}

/** The reads this page's changes make stale. */
const STALE_READS = ['get_admin_agent_status'] as const;

/**
 * components/platform/PlatformAdminAgentPage: 平台 · 管理员智能体 (`#/platform/admin-agent`, S11
 * AA4c-3; the AA4 plan F3/F4/F10 and the AA4c plan D1, D6, D7). The reader's own admin agent — a
 * platform administrator's, acting only in trial workspaces and changing nothing outside them but
 * by an admin proposal someone else applies — in each trial workspace they are a person in
 * (`get_admin_agent_status`):
 *
 * - whether it may start there, and if not why, in the reader's words (`refusal`); the platform's
 *   switch is the host environment's and only said here, never changed;
 * - 目标工作区: the workspaces it may propose to (`set_admin_agent_targets`) — one choice for every
 *   admin agent Chat of the reader in that trial workspace, which the page says in so many words;
 * - its session, and 停止 (`stop_admin_agent`) there or everywhere;
 * - 打开管理员对话 — switching to the trial workspace.
 *
 * Its model use is counted in the reader's own user budget, as the entry agent's is.
 */
export function PlatformAdminAgentPage({
  http,
  onOpenChats,
  focusWorkspaceId,
  openTargets = false,
}: PlatformAdminAgentPageProps) {
  const t = useT();
  const status = useCapability<AdminAgentStatusWire>(http, 'get_admin_agent_status');

  async function reload(): Promise<void> {
    for (const name of STALE_READS) invalidateCapability(http, name);
    await status.reload();
  }

  // What the last 停止 did, and where (`null`: every trial workspace), said on the page (it stays
  // until the next stop or a reload).
  const [stopped, setStopped] = useState<StoppedNote | null>(null);
  function onStopped(result: AdminAgentStopResultWire, where: string | null): void {
    setStopped({ result, where });
    void reload();
  }

  // The targets link opens 选择目标工作区 once per arrival: closing it drops the link here (the hash
  // loses `/targets` by `replaceState`, which fires no `hashchange`, so the route still carries it
  // — and a card remounted by a reload must not open the dialog again).
  const linkedTargets = openTargets ? (focusWorkspaceId ?? null) : null;
  const [targetsLink, setTargetsLink] = useState(linkedTargets !== null);
  useEffect(() => {
    setTargetsLink(linkedTargets !== null);
  }, [linkedTargets]);

  const data = status.state.status === 'ready' ? status.state.data : null;
  const withSession = data?.workspaces.filter((workspace) => workspace.session !== null) ?? [];

  return (
    <div className="page" data-testid="platform-admin-agent-page">
      <PageHeader
        title={t('管理员智能体', 'Admin agent')}
        description={t(
          '替你在试验工作区里试做改动，做好了提成管理员提案，由你和各工作区的所有者决定。',
          'Tries changes out for you in trial workspaces and turns them into admin proposals, which you and each workspace’s owner decide.',
        )}
        more={t(
          '你自己的管理员智能体：它只在试验工作区里替你试做改动，做好后向你选的目标工作区提出管理员提案；平台部分在「管理员提案」里审阅，工作区部分由各工作区的所有者决定。它用的模型额度算在你的用户预算里，和智能体一样。',
          'Your own admin agent: it tries changes out for you in trial workspaces only, then makes an admin proposal to the target workspaces you choose; its platform part is reviewed in Admin proposals, and each workspace part is decided by that workspace’s owner. Its model use counts towards your own user budget, as the agent’s does.',
        )}
        breadcrumb={breadcrumbFor('platformAdminAgent', t)}
        actions={
          <>
            <Button variant="ghost" onClick={() => void reload()} data-testid="admin-agent-refresh">
              {t('刷新', 'Refresh')}
            </Button>
            {/* UX P3-3 on #945: another trial workspace, once there is one (the empty state has
                its own). */}
            {data !== null && data.workspaces.length > 0 ? (
              <RouteLink
                href={hrefs.platformWorkspacesCreate('admin_trial')}
                className={buttonVariants({ variant: 'secondary' })}
                testId="admin-agent-header-create-trial"
              >
                {t('新建试验工作区', 'Create a trial workspace')}
              </RouteLink>
            ) : null}
            {withSession.length > 1 ? (
              <StopAdminAgent http={http} workspace={null} onStopped={onStopped} />
            ) : null}
          </>
        }
      />

      {status.state.status === 'loading' ? (
        <SkeletonRows count={3} label={t('正在读取管理员智能体…', 'Loading the admin agent')} />
      ) : status.state.status === 'error' ? (
        <ErrorBanner
          error={status.state.error}
          title={t('读不到管理员智能体', 'Could not read the admin agent')}
          onRetry={() => void status.reload()}
          testId="admin-agent-error"
        />
      ) : data !== null ? (
        <div className="stack">
          {stopped !== null ? (
            <Notice testId="admin-agent-stopped">{stoppedText(stopped, t)}</Notice>
          ) : null}
          {data.enabled ? null : (
            <Notice tone="warn" testId="admin-agent-switched-off">
              {adminAgentRefusalText('switched_off', t)}
            </Notice>
          )}
          {data.workspaces.length === 0 ? (
            <EmptyState
              title={t('你还不在任何试验工作区里', 'You are not in any trial workspace yet')}
              body={t(
                '管理员智能体只在试验工作区里运行：先新建一个试验工作区（你是它的第一位所有者），再回到这里选目标工作区、打开管理员对话。',
                'The admin agent runs only in trial workspaces: create one first (you are its first owner), then come back here to choose its targets and open an admin agent chat.',
              )}
              action={
                <RouteLink
                  href={hrefs.platformWorkspacesCreate('admin_trial')}
                  className={buttonVariants({ variant: 'primary' })}
                  testId="admin-agent-create-trial"
                >
                  {t('新建试验工作区', 'Create a trial workspace')}
                </RouteLink>
              }
              testId="admin-agent-no-trial-workspace"
            />
          ) : (
            data.workspaces.map((workspace) => (
              <TrialWorkspaceCard
                key={workspace.workspaceId}
                http={http}
                workspace={workspace}
                only={data.workspaces.length === 1}
                focused={workspace.workspaceId === focusWorkspaceId}
                openTargets={workspace.workspaceId === focusWorkspaceId && targetsLink}
                onTargetsLinkDone={() => setTargetsLink(false)}
                onChanged={() => void reload()}
                onStopped={onStopped}
                onOpenChats={onOpenChats}
              />
            ))
          )}
          <p className="text-3" data-testid="admin-agent-proposals-link">
            {t('它提出的管理员提案在', 'The admin proposals it makes are in')}{' '}
            <RouteLink href={hrefs.platformAdminProposals()} className="link-inline">
              {t('平台 · 管理员提案', 'Platform · Admin proposals')}
            </RouteLink>
            {t('。', '.')}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function TrialWorkspaceCard({
  http,
  workspace,
  only,
  focused,
  openTargets,
  onTargetsLinkDone,
  onChanged,
  onStopped,
  onOpenChats,
}: {
  readonly http: CapabilityCaller;
  readonly workspace: AdminAgentTrialWorkspaceWire;
  /** The page's one trial workspace: opening its chat is then the page's one primary action. */
  readonly only: boolean;
  readonly focused: boolean;
  readonly openTargets: boolean;
  /** The dialog the targets link opened was closed: the page drops the link. */
  readonly onTargetsLinkDone: () => void;
  readonly onChanged: () => void;
  readonly onStopped: (result: AdminAgentStopResultWire, where: string | null) => void;
  readonly onOpenChats: (workspaceId: string, mode: 'open' | 'view') => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const { refusal } = workspace;
  // The switch being off is said once for the page; any other reason is this workspace's own.
  const ownRefusal = refusal !== null && refusal !== 'switched_off' ? refusal : null;
  // Its Chats can still be read with the switch off; every other reason refuses reading too.
  const readable = refusal === null || refusal === 'switched_off';

  // S11 AA4e (UX P3-2 on #945): the link that named this card brings it into view, and opens its
  // targets when it asked for them (and they can be chosen here).
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused) cardRef.current?.scrollIntoView?.({ block: 'start' });
  }, [focused]);
  useEffect(() => {
    if (openTargets && readable) setEditing(true);
  }, [openTargets, readable]);

  return (
    // A plain wrapper holds the ref (kit/section's DashboardCard does not forward one).
    <div ref={cardRef}>
      <DashboardCard
        data-testid="admin-agent-workspace"
        data-workspace-id={workspace.workspaceId}
        data-focused={focused ? 'true' : undefined}
        className={focused ? 'ring-2 ring-accent' : undefined}
        title={
          <span className="row-wrap">
            <span>{workspace.name}</span>
            <StatusChip machine="workspacePurpose" status="admin_trial" size="s" />
          </span>
        }
        actions={
          refusal === null ? (
            <Button
              variant={only ? 'primary' : 'secondary'}
              size="s"
              onClick={() => onOpenChats(workspace.workspaceId, 'open')}
              data-testid="admin-agent-open-chat"
            >
              {t('打开管理员对话', 'Open the admin agent chat')}
            </Button>
          ) : readable ? (
            <Button
              size="s"
              onClick={() => onOpenChats(workspace.workspaceId, 'view')}
              data-testid="admin-agent-view-chats"
            >
              {t('查看管理员对话', 'View admin agent chats')}
            </Button>
          ) : null
        }
      >
        <div className="stack">
          {ownRefusal !== null ? (
            <Notice tone="warn" testId="admin-agent-refusal">
              {t('管理员智能体不能在这里开始：', 'The admin agent cannot start here: ')}
              {adminAgentRefusalText(ownRefusal, t)}
            </Notice>
          ) : null}

          <section className="stack-s" data-testid="admin-agent-targets">
            <div className="row">
              <h3 className="grow text-13 font-semibold">{t('目标工作区', 'Target workspaces')}</h3>
              {readable ? (
                <Button
                  size="s"
                  onClick={() => setEditing(true)}
                  data-testid="admin-agent-choose-targets"
                >
                  {t('选择目标工作区', 'Choose target workspaces')}
                </Button>
              ) : null}
            </div>
            <p className="text-3" data-testid="admin-agent-targets-shared-short">
              {/* UX P3-3 on #943: the whole of it is in the dialog. */}
              {t(
                '这个试验工作区里你的所有管理员对话共用这组目标。',
                'All of your admin agent chats in this trial workspace share these targets.',
              )}
            </p>
            {workspace.targets.length === 0 ? (
              <p className="text-3" data-testid="admin-agent-no-targets">
                {t(
                  '还没有选目标工作区：管理员智能体现在不能向任何工作区提出管理员提案。',
                  'No target workspaces yet: the admin agent cannot make an admin proposal to any workspace.',
                )}
              </p>
            ) : (
              <ul className="stack-s" aria-label={t('目标工作区', 'Target workspaces')}>
                {workspace.targets.map((target) => (
                  <li
                    key={target.workspaceId}
                    className="row-wrap"
                    data-testid="admin-agent-target"
                    data-workspace-id={target.workspaceId}
                  >
                    <span>{target.name}</span>
                    {target.status === 'disabled' ? (
                      <>
                        <StatusChip machine="workspaceStatus" status="disabled" size="s" />
                        <span className="text-3">
                          {t('已停用，向它提议会被拒绝', 'disabled; proposing to it is refused')}
                        </span>
                      </>
                    ) : null}
                    <span className="text-3" title={formatDateTime(target.chosenAt)}>
                      {t('选于', 'chosen')} {formatRelative(target.chosenAt, t)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="stack-s" data-testid="admin-agent-session">
            <div className="row">
              <h3 className="grow text-13 font-semibold">{t('会话', 'Session')}</h3>
              {workspace.session !== null ? (
                <StopAdminAgent http={http} workspace={workspace} onStopped={onStopped} />
              ) : null}
            </div>
            {workspace.session !== null ? (
              <KeyValue
                items={[
                  {
                    key: 'started',
                    label: t('开始于', 'Started'),
                    value: formatDateTime(workspace.session.startedAt),
                  },
                  {
                    key: 'expires',
                    label: t('到期', 'Expires'),
                    value:
                      workspace.session.expiresAt === null
                        ? t('不会自动到期', 'Does not expire on its own')
                        : formatDateTime(workspace.session.expiresAt),
                  },
                ]}
              />
            ) : (
              <p className="text-3" data-testid="admin-agent-no-session">
                {t(
                  '现在没有在用的会话。在管理员对话里发一条消息，就会开一个新会话。',
                  'No session is open now. Sending a message in an admin agent chat opens a new one.',
                )}
              </p>
            )}
          </section>
        </div>

        <AdminAgentTargetsDialog
          http={http}
          workspace={editing ? workspace : null}
          onClose={() => {
            setEditing(false);
            // Opened by the link: a reload stays on the card, without opening the dialog again.
            if (openTargets) {
              onTargetsLinkDone();
              window.history.replaceState(
                null,
                '',
                hrefs.platformAdminAgent(workspace.workspaceId),
              );
            }
          }}
          onSaved={onChanged}
        />
      </DashboardCard>
    </div>
  );
}

/** 停止 — in one trial workspace (`workspace`), or everywhere (`null`). */
function StopAdminAgent({
  http,
  workspace,
  onStopped,
}: {
  readonly http: CapabilityCaller;
  readonly workspace: AdminAgentTrialWorkspaceWire | null;
  readonly onStopped: (result: AdminAgentStopResultWire, where: string | null) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const all = workspace === null;
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={setOpen}
      danger
      testId={all ? 'admin-agent-stop-all-confirm' : 'admin-agent-stop-confirm'}
      anchor={
        <Button
          variant="danger"
          size="s"
          onClick={() => setOpen(true)}
          data-testid={all ? 'admin-agent-stop-all' : 'admin-agent-stop'}
        >
          {all ? t('全部停止', 'Stop everywhere') : t('停止', 'Stop')}
        </Button>
      }
      title={
        all
          ? t(
              '在所有试验工作区停止管理员智能体？',
              'Stop the admin agent in every trial workspace?',
            )
          : t('在这个试验工作区停止管理员智能体？', 'Stop the admin agent in this trial workspace?')
      }
      {...(workspace !== null ? { target: workspace.name } : {})}
      impact={[
        t(
          '它的会话和会话凭证立刻吊销，管理员对话里正在跑的这一轮会停下。',
          'Its session and the credential under it are revoked at once, and a running turn in an admin agent chat stops.',
        ),
        t(
          '对话都还在；之后再发消息，会开一个新会话。',
          'The chats stay; the next message opens a new session.',
        ),
        t('已经提出的管理员提案不受影响。', 'Admin proposals it already made are not affected.'),
      ]}
      confirmLabel={t('停止', 'Stop')}
      onConfirm={async () => {
        const result = await http.call<AdminAgentStopResultWire>(
          'stop_admin_agent',
          workspace !== null ? { trialWorkspaceId: workspace.workspaceId } : {},
        );
        onStopped(result, workspace?.name ?? null);
      }}
    />
  );
}

/** The last 停止's result, and the trial workspace it was in (`null`: every one). */
interface StoppedNote {
  readonly result: AdminAgentStopResultWire;
  readonly where: string | null;
}

/** What a 停止 did (UX P3-4 on #943): where, how many sessions, and turns only when some ran. */
function stoppedText({ result, where }: StoppedNote, t: Translate): string {
  const zhWhere = where === null ? '在所有试验工作区' : `在「${where}」`;
  const enWhere = where === null ? 'in every trial workspace' : `in “${where}”`;
  const zhTurns = result.stoppedTurns > 0 ? `，停下了 ${result.stoppedTurns} 轮` : '';
  const enTurns = result.stoppedTurns > 0 ? `, ${result.stoppedTurns} turn(s) stopped` : '';
  return t(
    `已${zhWhere}停止管理员智能体：吊销了 ${result.revokedSessions} 个会话${zhTurns}。对话都还在，之后再发消息会开一个新会话。`,
    `The admin agent is stopped ${enWhere}: ${result.revokedSessions} session(s) revoked${enTurns}. The chats stay; the next message opens a new session.`,
  );
}
