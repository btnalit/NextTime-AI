import type { GoalRunWire } from '@nexttime/shared';
import { type FormEvent, type KeyboardEvent, useCallback, useMemo, useRef, useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import { useDecisionsValue } from '../../hooks/useDecisions.js';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import { type ChatSummary, chatTitle, isArchived } from '../../lib/chat-lifecycle.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { goalWait } from '../../lib/decisions.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import type { WorkspaceInfo } from '../../lib/governance.js';
import { useLang, useT } from '../../lib/i18n.js';
import { newIdempotencyKey } from '../../lib/pending-send.js';
import { hrefs } from '../../lib/router.js';
import { DecisionList } from '../decisions/DecisionList.js';
import { Button } from '../kit/button.js';
import { StatusStrip, type StatusStripItem } from '../kit/data-panel.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Textarea } from '../kit/textarea.js';
import { ExecutionReadinessCard } from '../readiness/ExecutionReadinessCard.js';

/** How many chats 最近对话 lists. */
const RECENT_CHATS = 5;
/** `list_goals`' ceiling: the strip counts the person's newest goals up to it. */
const GOALS_READ = 200;

export interface TodayPageProps {
  /** `session.http` — workspace reads (`get_workspace`, `list_goals`, readiness). */
  readonly http: CapabilityCaller;
  /** `session.ws` — the chat-group calls (`list_chats`, `new_chat`, `send_chat_message`). */
  readonly client: CapabilityCaller;
  readonly onOpenChat: (chatId: string) => void;
  /** A platform administrator in a trial workspace — the readiness strip says so (legacy 624). */
  readonly trialWorkspace?: boolean;
}

/**
 * components/today/TodayPage (console redesign batch 1b, decision D7): where the console opens.
 * Four things, in the order a person needs them — a greeting with a box to ask the agent (it
 * starts a chat), what waits on them (`lib/decisions`, the bell's list in full), how their goals
 * stand, whether their agent can act (the readiness strip) and the chats they were in. No
 * schedules: the platform has none to show (design review, round 4).
 */
export function TodayPage({ http, client, onOpenChat, trialWorkspace = false }: TodayPageProps) {
  return (
    <div className="page today" data-testid="today-page">
      <TodayGreeting http={http} />
      <AskBox client={client} onOpenChat={onOpenChat} />
      <ExecutionReadinessCard
        http={http}
        currentHref={hrefs.today()}
        trialWorkspace={trialWorkspace}
      />
      <div className="today-grid">
        <div className="today-main">
          <WaitingOnYou />
          <MyGoals http={http} />
        </div>
        <div className="today-side">
          <RecentChats client={client} />
        </div>
      </div>
    </div>
  );
}

function greeting(hour: number, t: ReturnType<typeof useT>): string {
  if (hour >= 5 && hour < 11) return t('早上好', 'Good morning');
  if (hour >= 11 && hour < 13) return t('中午好', 'Good afternoon');
  if (hour >= 13 && hour < 18) return t('下午好', 'Good afternoon');
  return t('晚上好', 'Good evening');
}

/** The page heading: a greeting with the person's name, and today's date in their language. */
function TodayGreeting({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const { lang } = useLang();
  const workspace = useCapability<WorkspaceInfo>(http, 'get_workspace');
  const name =
    workspace.state.status === 'ready' ? workspace.state.data.caller.displayName : undefined;
  const now = new Date();
  const date = new Intl.DateTimeFormat(lang === 'en' ? 'en' : 'zh-CN', {
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  }).format(now);
  const hello = greeting(now.getHours(), t);
  return (
    <header className="today-head">
      <h1 className="today-title">
        {hello}
        {name ? (
          <>
            {t('，', ', ')}
            {/* The signed-in name differs between CI stacks (`data-volatile`, the gate masks). */}
            <span data-volatile>{name}</span>
          </>
        ) : null}
      </h1>
      <p className="today-date">{date}</p>
    </header>
  );
}

/**
 * Ask the agent from 今天: the question opens a new chat and is sent there, and the chat opens.
 * The message carries an idempotency key (legacy 673), kept while the same text is retried, so a
 * send that timed out but landed is not sent a second time.
 */
function AskBox({
  client,
  onOpenChat,
}: {
  readonly client: CapabilityCaller;
  readonly onOpenChat: (chatId: string) => void;
}) {
  const t = useT();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  // The chat and key of the last try, kept while its text is unchanged.
  const attempt = useRef<{ text: string; chatId: string | null; key: string } | null>(null);

  async function ask(): Promise<void> {
    const question = text.trim();
    if (question === '' || busy) return;
    setBusy(true);
    setError(null);
    if (attempt.current?.text !== question) {
      attempt.current = { text: question, chatId: null, key: newIdempotencyKey() };
    }
    const current = attempt.current;
    try {
      if (current.chatId === null) {
        const chat = await client.call<ChatSummary>('new_chat', {});
        current.chatId = chat.id;
      }
      await client.call('send_chat_message', {
        chatId: current.chatId,
        text: question,
        idempotencyKey: current.key,
      });
      attempt.current = null;
      setText('');
      onOpenChat(current.chatId);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent): void {
    event.preventDefault();
    void ask();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void ask();
    }
  }

  return (
    <form className="today-ask" onSubmit={onSubmit} data-testid="today-ask">
      <div className="today-ask-box">
        <Textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t(
            '想让智能体做什么？比如：汇总本周未关闭的工单',
            'What should your agent do? For example: summarise this week’s open tickets',
          )}
          aria-label={t('问智能体', 'Ask your agent')}
          disabled={busy}
          minRows={2}
        />
        {/* ux-lint-allow-disabled: the box is empty, or a question is being sent. */}
        <Button
          type="submit"
          variant="primary"
          disabled={busy || text.trim() === ''}
          aria-busy={busy || undefined}
        >
          <Icon name="send" size="s" />
          {t('开始对话', 'Start a chat')}
        </Button>
      </div>
      <p className="today-ask-hint">
        <span>
          {t(
            '会开一个新对话；执行类动作仍会先经审批。',
            'This starts a new chat; actions that execute something still wait for approval.',
          )}
        </span>
      </p>
      {error !== null ? <ErrorBanner error={error} onRetry={() => void ask()} /> : null}
    </form>
  );
}

/** 「等你决定」 in full — the bell's list, from the same read. */
function WaitingOnYou() {
  const t = useT();
  const { items, counts, ready, applies } = useDecisionsValue();
  if (!applies) return null;
  const title = t('等你决定', 'Waiting on you');
  return (
    <DashboardCard
      title={
        <>
          {title}
          {ready && counts.total > 0 ? <span className="today-count">{counts.total}</span> : null}
        </>
      }
      padded={false}
      data-testid="today-decisions"
    >
      {!ready ? (
        <div className="p-4">
          <SkeletonRows count={3} />
        </div>
      ) : items.length === 0 ? (
        <p className="today-empty">
          <Icon name="check" size="s" />
          {t(
            '现在没有等你决定的事。有新的审批、检查点、连接申请或目标需要你时会出现在这里。',
            'Nothing is waiting on you. New approvals, checkpoints, connection requests and goals that need you show up here.',
          )}
        </p>
      ) : (
        <DecisionList items={items} label={title} testId="today-decision-list" />
      )}
    </DashboardCard>
  );
}

/** How the person's own goals stand: one status strip, each status opening 目标. Only for a role
 *  that can confirm a goal: an auditor reads goals but never has one of its own to confirm (D9, and
 *  the empty state's next step — ask in a chat, then confirm — would be a dead end for it). */
function MyGoals({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const { principalId } = useWorkspaceIdentity(http);
  const can = useRoleCan(http);
  const reads = principalId !== null && can('list_goals') === true && can('confirm_goal') === true;
  const goals = useCapability<{ items: readonly GoalRunWire[]; nextCursor?: string | null }>(
    http,
    'list_goals',
    { onBehalfOf: principalId, limit: GOALS_READ },
    { enabled: reads },
  );
  // GO19a-2: a goal waiting at a checkpoint of its requester's is running, and waits on them.
  const { items } = useDecisionsValue();
  if (!reads) return null;
  const asking = new Set(items.flatMap((item) => item.goalRunId ?? []));
  const title = t('我的目标', 'My goals');
  if (goals.state.status === 'loading') {
    return (
      <DashboardCard title={title} data-testid="today-goals">
        <SkeletonRows count={2} />
      </DashboardCard>
    );
  }
  if (goals.state.status === 'error') {
    return (
      <DashboardCard title={title} data-testid="today-goals">
        <ErrorBanner error={goals.state.error} onRetry={() => void goals.reload()} />
      </DashboardCard>
    );
  }
  const list = goals.state.data.items;
  const href = hrefs.goals();
  const more = goals.state.data.nextCursor
    ? t(`最近 ${GOALS_READ} 个`, `Newest ${GOALS_READ}`)
    : null;
  return (
    <DashboardCard
      title={title}
      actions={
        <a href={href} className="link-inline">
          {t('全部目标', 'All goals')}
        </a>
      }
      data-testid="today-goals"
    >
      {list.length === 0 ? (
        <p className="today-note">
          {t(
            '还没有目标。在对话里说出想达成的结果，智能体会拟一个计划给你确认。',
            'No goals yet. Say the outcome you want in a chat, and your agent drafts a plan for you to confirm.',
          )}
        </p>
      ) : (
        <>
          <StatusStrip
            label={title}
            items={goalStrip(list, asking, href, t)}
            testId="today-goal-strip"
          />
          {more !== null ? <p className="today-note">{more}</p> : null}
        </>
      )}
    </DashboardCard>
  );
}

function goalStrip(
  goals: readonly GoalRunWire[],
  asking: { has(goalRunId: string): boolean },
  href: string,
  t: ReturnType<typeof useT>,
): StatusStripItem[] {
  let waiting = 0;
  let running = 0;
  let paused = 0;
  let done = 0;
  let ended = 0;
  for (const goal of goals) {
    if (goalWait(goal) !== null || asking.has(goal.id)) waiting += 1;
    else if (goal.status === 'paused') paused += 1;
    else if (goal.status === 'completed') done += 1;
    else if (goal.status === 'cancelled' || goal.status === 'failed') ended += 1;
    else running += 1;
  }
  const cells: StatusStripItem[] = [
    { key: 'waiting', label: t('等你决定', 'Waiting on you'), count: waiting, tone: 'warn', href },
    { key: 'running', label: t('进行中', 'In progress'), count: running, tone: 'info', href },
    { key: 'done', label: t('已完成', 'Completed'), count: done, tone: 'ok', href },
  ];
  if (paused > 0) {
    cells.splice(2, 0, {
      key: 'paused',
      label: t('已暂停', 'Paused'),
      count: paused,
      tone: 'neutral',
      href,
    });
  }
  if (ended > 0) {
    cells.push({
      key: 'ended',
      label: t('取消或失败', 'Cancelled or failed'),
      count: ended,
      tone: 'neutral',
      href,
    });
  }
  return cells;
}

/** The chats the person was last in, newest activity first. */
function RecentChats({ client }: { readonly client: CapabilityCaller }) {
  const t = useT();
  const load = useCallback(
    () =>
      client.call<{ items: readonly ChatSummary[] }>('list_chats', {}).then((page) => page.items),
    [client],
  );
  const chats = useResource(load);
  const recent = useMemo(
    () =>
      chats.state.status === 'ready'
        ? [...chats.state.data]
            .filter((chat) => !isArchived(chat))
            .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
            .slice(0, RECENT_CHATS)
        : [],
    [chats.state],
  );
  const title = t('最近对话', 'Recent chats');
  return (
    <DashboardCard
      title={title}
      actions={
        <a href={hrefs.chats()} className="link-inline">
          {t('全部对话', 'All chats')}
        </a>
      }
      padded={false}
      data-testid="today-chats"
    >
      {chats.state.status === 'loading' ? (
        <div className="p-4">
          <SkeletonRows count={3} />
        </div>
      ) : chats.state.status === 'error' ? (
        <div className="p-4">
          <ErrorBanner error={chats.state.error} onRetry={() => void chats.reload()} />
        </div>
      ) : recent.length === 0 ? (
        <p className="today-note p-4">
          {t('还没有对话。在上面问一句就会开一个。', 'No chats yet. Ask above to start one.')}
        </p>
      ) : (
        <ul className="today-chat-list" aria-label={title}>
          {recent.map((chat) => (
            <li key={chat.id}>
              <a href={hrefs.chat(chat.id)} className="today-chat-link">
                <span className="today-chat-title truncate">{chatTitle(chat, t)}</span>
                <time
                  className="today-chat-time"
                  dateTime={chat.lastActivityAt}
                  title={formatDateTime(chat.lastActivityAt)}
                >
                  {formatRelative(chat.lastActivityAt, t)}
                </time>
              </a>
            </li>
          ))}
        </ul>
      )}
    </DashboardCard>
  );
}
