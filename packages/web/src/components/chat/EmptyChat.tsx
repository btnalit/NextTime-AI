import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { Button } from '../kit/button.js';
import { Icon, type IconName } from '../kit/icon.js';
import { RouteLink } from '../kit/route-link.js';
import { useShellActions } from '../shell/shell-actions.js';

export interface EmptyChatProps {
  readonly http: CapabilityCaller;
  readonly agentKind: 'entry' | 'admin_agent';
  /** Puts a text into the message box — absent where nothing can be sent (an archived chat): then
   *  only that there are no messages is said. */
  readonly onWrite?: (text: string) => void;
}

interface Opening {
  readonly icon: IconName;
  readonly title: string;
  readonly detail: string;
  /** What goes into the message box, to be finished and sent by the person… */
  readonly text?: string;
  /** …or the page that already answers it. */
  readonly href?: string;
}

/**
 * components/chat/EmptyChat (batch 13c, docs/console/chat-design-2026-12-24.md §10.4): a chat with
 * no messages asks what to do and offers three openings, each only to a reader who could see it
 * through. An opening is written into the message box, never sent. What waits for the reader's
 * approval is a link: no agent can list it (`list_action_requests` is a person's), so asking one
 * would get no answer.
 *
 * Legacy 1184: an admin agent's chat also says what that agent cannot do and leads to where it can
 * be asked for — a chat of the workspace it is about.
 */
export function EmptyChat({ http, agentKind, onWrite }: EmptyChatProps) {
  const t = useT();
  const can = useRoleCan(http);
  const canOpen = useCanOpen();
  const { newChat, creatingChat, canSwitchWorkspace, openPalette } = useShellActions();
  const adminAgent = agentKind === 'admin_agent';

  if (onWrite === undefined) {
    return (
      <section className="chat-empty" data-testid="chat-empty">
        <p className="chat-empty-text">
          {t('这个对话里没有消息。', 'There are no messages in this chat.')}
        </p>
      </section>
    );
  }

  const openings: Opening[] = [];
  if (adminAgent) {
    openings.push(
      {
        icon: 'connections',
        title: t('接入一个新系统', 'Connect a new system'),
        detail: t('它提申请，你录入凭证来完成', 'It asks; you enter the credential'),
        text: t('帮我接入一个新系统：', 'Help me connect a new system: '),
      },
      {
        icon: 'eye',
        title: t('看看平台现在的状态', 'See how the platform is doing'),
        detail: t(
          '系统接入、运行层、版本提醒和最近的变更',
          'Gates, the runtime, update reminders and recent changes',
        ),
        text: t(
          '看看平台现在的状态，有没有要处理的？',
          'How is the platform doing — is there anything to deal with?',
        ),
      },
      {
        icon: 'edit',
        title: t('给目标工作区提一项改动', 'Propose a change to a target workspace'),
        detail: t(
          '先在这里试，再提出管理员提案',
          'Tried out here first, then made an admin proposal',
        ),
        text: t(
          '我想给目标工作区做一项改动：',
          'I want to change something in a target workspace: ',
        ),
      },
    );
  } else {
    openings.push({
      icon: 'connections',
      title: t('看看现在接入了哪些系统', 'See which systems are connected'),
      detail: t('列出可用的系统和各自能做的事', 'The systems you can use and what each can do'),
      text: t(
        '看看现在接入了哪些系统，各自能做什么？',
        'Which systems are connected, and what can each of them do?',
      ),
    });
    if (can('confirm_goal') === true) {
      openings.push({
        icon: 'flag',
        title: t('把一件事拆成目标', 'Turn something into a goal'),
        detail: t(
          '说一件要分几步做的事，由它提出计划',
          'Describe something that takes several steps; it proposes the plan',
        ),
        text: t('帮我把这件事拆成目标：', 'Help me turn this into a goal: '),
      });
    }
    if (can('approve') === true && canOpen(hrefs.approvals()) !== false) {
      openings.push({
        icon: 'approvals',
        title: t('有哪些事在等我批', 'See what waits for my approval'),
        detail: t('去审批中心看等你决定的', 'Open the approvals waiting for your decision'),
        href: hrefs.approvals(),
      });
    }
  }
  return (
    <section className="chat-empty" data-testid="chat-empty">
      <h2 className="chat-empty-title">
        {adminAgent
          ? t('平台上要改什么？', 'What should change on the platform?')
          : t('今天要处理什么？', 'What needs doing today?')}
      </h2>
      <p className="chat-empty-text">
        {adminAgent
          ? t(
              '它在这个试验工作区里申请接入系统、试 Worker、试改动，再向你选的目标工作区提出管理员提案；要执行的动作都走审批，要人批准的会等你。',
              'In this trial workspace it asks to connect systems, tries Workers and changes out, then makes an admin proposal to the target workspaces you chose. Anything it would execute goes through approval; what needs a person waits for you.',
            )
          : t(
              '它能查看已接入的系统、提出动作并交给 Worker 去做；要执行的动作都走审批，要人批准的会等你。',
              'It can look at the connected systems, propose actions and hand them to Workers. Anything it would execute goes through approval; what needs a person waits for you.',
            )}
      </p>
      <ul className="chat-openings" aria-label={t('可以这样开头', 'Ways to start')}>
        {openings.map((opening) => {
          const face = (
            <>
              <Icon name={opening.icon} className="chat-opening-icon" />
              <span className="chat-opening-words">
                <span className="chat-opening-title">{opening.title}</span>
                <span className="chat-opening-detail">{opening.detail}</span>
              </span>
            </>
          );
          return (
            <li key={opening.title}>
              {opening.href !== undefined ? (
                <RouteLink href={opening.href} className="chat-opening">
                  {face}
                </RouteLink>
              ) : (
                <button
                  type="button"
                  className="chat-opening"
                  onClick={() => onWrite(opening.text ?? '')}
                >
                  {face}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {adminAgent ? (
        <div className="chat-empty-elsewhere" data-testid="chat-admin-agent-elsewhere">
          <p>
            {t(
              '它不能提目标，不能建定时任务，也不替别的工作区办日常的事。这些要在那个工作区的对话里说。',
              'It cannot propose goals or set up scheduled tasks, and it does not do the everyday work of other workspaces. Ask for those in a chat of the workspace they are about.',
            )}
          </p>
          <div className="row-wrap">
            {canSwitchWorkspace ? (
              <Button size="s" onClick={() => openPalette('workspaces')}>
                {t('去别的工作区', 'Go to another workspace')}
              </Button>
            ) : null}
            {newChat !== null ? (
              // ux-lint-allow-disabled: a new chat is being created; it opens when it is.
              <Button size="s" onClick={newChat} disabled={creatingChat}>
                {t('在这个工作区开新对话', 'New chat in this workspace')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
