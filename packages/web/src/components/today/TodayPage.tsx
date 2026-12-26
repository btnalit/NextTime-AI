import type { GoalRunWire } from '@nexttime/shared';
import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import { useDecisionsValue } from '../../hooks/useDecisions.js';
import { useGoalRefresh } from '../../hooks/useGoalRefresh.js';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import { type ChatSummary, chatTitle, isArchived } from '../../lib/chat-lifecycle.js';
import { chatDayLabel, chatListTime, groupChatsByDay } from '../../lib/chat-list.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { type DecisionItem, goalWait, namedDetail } from '../../lib/decisions.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { goalPauseReasonLabel, goalStepProgress, isTerminalGoalStatus } from '../../lib/goals.js';
import type { WorkspaceInfo } from '../../lib/governance.js';
import { useLang, useT } from '../../lib/i18n.js';
import { newIdempotencyKey } from '../../lib/pending-send.js';
import { hrefs } from '../../lib/router.js';
import { deriveGoalRunStatus, labelText, statusChipStyle } from '../../lib/status-tone.js';
import { useGatekeeperDirectory, usePrincipalNames } from '../approvals/useDirectoryNames.js';
import { DecisionList } from '../decisions/DecisionList.js';
import { DecisionsIncomplete } from '../decisions/DecisionsIncomplete.js';
import { Button } from '../kit/button.js';
import { StatusStrip, type StatusStripItem } from '../kit/data-panel.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { MoreToggle } from '../kit/more-toggle.js';
import { RouteLink } from '../kit/route-link.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Textarea } from '../kit/textarea.js';
import { ExecutionReadinessCard } from '../readiness/ExecutionReadinessCard.js';

/** How many chats 最近对话 lists. */
const RECENT_CHATS = 5;
/** `list_goals`' ceiling: the strip counts the person's newest goals up to it. */
const GOALS_READ = 200;
/** How many of the goals still open are listed under the strip. */
const OPEN_GOALS = 3;
/** How often 我的目标 is read again while one of them is open: a goal moved from elsewhere pushes
 *  nothing (legacy 1236). */
const GOALS_REFRESH_MS = 30_000;
/** How many decisions 等你决定 lists before 「还有 N 件」: a long list would push 我的智能体, which
 *  a chat links to, off the first screen. */
const DECISIONS_SHOWN = 5;
/** How often 最近对话 is read again while one of its chats is being answered (as `ChatListPane`). */
const OPEN_TURN_REFRESH_MS = 5_000;
/** Below this the right column's cards go under the left one's (design §11.6). */
const ONE_COLUMN_QUERY = '(max-width: 1179px)';

export interface TodayPageProps {
  /** `session.http` — workspace reads (`get_workspace`, `list_goals`, readiness). */
  readonly http: CapabilityCaller;
  /** `session.ws` — the chat-group calls (`list_chats`, `new_chat`, `send_chat_message`). */
  readonly client: CapabilityCaller;
  readonly pushes: PushSource;
  readonly onOpenChat: (chatId: string) => void;
  /** A platform administrator in a trial workspace — the agent's card says so (legacy 624). */
  readonly trialWorkspace?: boolean;
}

/**
 * components/today/TodayPage (console redesign batch 1b, decision D7; laid out anew in batch 14a,
 * docs/console/modules-design-2026-12-24.md §11.6): where the console opens. A greeting, a box to
 * ask the agent (it starts a chat), then two columns — what waits on the person (`lib/decisions`,
 * the bell's list in full) and their goals; what their agent can use and the chats they were in.
 * In one column the agent's card comes second, so the page is built in that order rather than
 * moved there by CSS: what is read and tabbed through is what is seen.
 */
export function TodayPage({
  http,
  client,
  pushes,
  onOpenChat,
  trialWorkspace = false,
}: TodayPageProps) {
  const oneColumn = useMediaQuery(ONE_COLUMN_QUERY);
  const waiting = <WaitingOnYou http={http} />;
  const goals = <MyGoals http={http} pushes={pushes} />;
  const agent = <ExecutionReadinessCard http={http} trialWorkspace={trialWorkspace} />;
  const chats = <RecentChats client={client} />;
  return (
    <div className="page today" data-testid="today-page">
      <TodayGreeting http={http} />
      <AskBox client={client} onOpenChat={onOpenChat} />
      {oneColumn ? (
        <div className="today-column">
          {waiting}
          {agent}
          {goals}
          {chats}
        </div>
      ) : (
        <div className="today-grid">
          <div className="today-column">
            {waiting}
            {goals}
          </div>
          <div className="today-column">
            {agent}
            {chats}
          </div>
        </div>
      )}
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
  const day = { month: 'long', day: 'numeric' } as const;
  // Chinese runs the weekday into the date; a space sets the two apart.
  const date =
    lang === 'en'
      ? now.toLocaleDateString('en', { ...day, weekday: 'long' })
      : `${now.toLocaleDateString('zh-CN', day)} ${now.toLocaleDateString('zh-CN', { weekday: 'long' })}`;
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
      <p className="today-date" data-volatile>
        {date}
      </p>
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
          minRows={1}
        />
        <div className="today-ask-foot">
          <p className="today-ask-hint">
            {t(
              '会开一个新对话。要在系统里动手的事，仍然先经审批。',
              'This starts a new chat. Anything that acts in a system still goes through approval first.',
            )}
          </p>
          {/* ux-lint-allow-disabled: the box is empty, or a question is being sent. */}
          <Button
            type="submit"
            variant="primary"
            className="today-ask-send p-0"
            aria-label={t('开始对话', 'Start a chat')}
            title={t('开始对话', 'Start a chat')}
            disabled={busy || text.trim() === ''}
            aria-busy={busy || undefined}
          >
            <Icon name="arrow-up" />
          </Button>
        </div>
      </div>
      {error !== null ? <ErrorBanner error={error} onRetry={() => void ask()} /> : null}
    </form>
  );
}

/** 「等你决定」 — the bell's list, from the same read: the first few, the rest one press away. */
function WaitingOnYou({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const { items, counts, ready, incomplete, applies } = useDecisionsValue();
  const [expanded, setExpanded] = useState(false);
  if (!applies) return null;
  const title = t('等你决定', 'Waiting on you');
  const shown = expanded ? items : items.slice(0, DECISIONS_SHOWN);
  // From the title's count: admin proposals are one row, the last, that stands for several.
  const folded = counts.total - DECISIONS_SHOWN;
  return (
    <DashboardCard
      title={
        <>
          {title}
          {ready && counts.total > 0 ? <span className="today-count">{counts.total}</span> : null}
        </>
      }
      actions={
        <RouteLink href={hrefs.approvals()} className="link-inline text-13" whenRefused="hide">
          {t('去审批中心', 'Go to Approvals')}
        </RouteLink>
      }
      padded={false}
      data-testid="today-decisions"
    >
      {!ready ? (
        <div className="p-4">
          <SkeletonRows count={3} />
        </div>
      ) : items.length === 0 && incomplete ? null : items.length === 0 ? (
        <p className="today-empty">
          <Icon name="check" size="s" />
          {t(
            '现在没有等你决定的事。有新的审批、检查点、连接申请或目标需要你时会出现在这里。',
            'Nothing is waiting on you. New approvals, checkpoints, connection requests and goals that need you show up here.',
          )}
        </p>
      ) : (
        <>
          {items.some((item) => item.target !== undefined || item.requestedBy !== undefined) ? (
            <NamedDecisions http={http} items={shown} label={title} />
          ) : (
            <DecisionList items={shown} label={title} testId="today-decision-list" />
          )}
          {items.length > DECISIONS_SHOWN ? (
            <MoreToggle
              expanded={expanded}
              onChange={setExpanded}
              more={t(`还有 ${folded} 件`, `${folded} more`)}
              testId="today-decisions-toggle"
            />
          ) : null}
        </>
      )}
      {ready && incomplete ? <DecisionsIncomplete testId="today-decisions-incomplete" /> : null}
    </DashboardCard>
  );
}

/** The list once an action or a connection request is in it: only then are the names read. */
function NamedDecisions({
  http,
  items,
  label,
}: {
  readonly http: CapabilityCaller;
  readonly items: readonly DecisionItem[];
  readonly label: string;
}) {
  const t = useT();
  const systems = useGatekeeperDirectory(http).names;
  const people = usePrincipalNames(http);
  const named = useMemo(
    () => items.map((item) => ({ ...item, detail: namedDetail(item, { systems, people }, t) })),
    [items, systems, people, t],
  );
  return <DecisionList items={named} label={label} testId="today-decision-list" />;
}

/** How the person's own goals stand: one status strip, each status opening 目标, and the first few
 *  still open. Only for a role
 *  that can confirm a goal: an auditor reads goals but never has one of its own to confirm (D9, and
 *  the empty state's next step — ask in a chat, then confirm — would be a dead end for it). */
function MyGoals({
  http,
  pushes,
}: {
  readonly http: CapabilityCaller;
  readonly pushes: PushSource;
}) {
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
  useGoalRefresh(pushes, goals.reload, {
    anyOpen:
      goals.state.status === 'ready' &&
      goals.state.data.items.some((goal) => !isTerminalGoalStatus(goal.status)),
    everyMs: GOALS_REFRESH_MS,
  });
  // GO19a-2: a goal waiting at a checkpoint of its requester's is running, and waits on them.
  const { items } = useDecisionsValue();
  if (!reads) return null;
  const asking = new Set(items.flatMap((item) => item.goalRunId ?? []));
  /** The one test of 「等你决定」 for the strip, the order of the list and its chips. */
  const waitsOnReader: GoalTest = (goal) => goalWait(goal) !== null || asking.has(goal.id);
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
        <ErrorBanner
          error={goals.state.error}
          title={t('无法加载我的目标', 'Could not load your goals')}
          onRetry={() => void goals.reload()}
        />
      </DashboardCard>
    );
  }
  const list = goals.state.data.items;
  const open = openGoals(list, waitsOnReader);
  const href = hrefs.goals();
  const more = goals.state.data.nextCursor
    ? t(`最近 ${GOALS_READ} 个`, `Newest ${GOALS_READ}`)
    : null;
  return (
    <DashboardCard
      title={title}
      actions={
        <a href={href} className="link-inline text-13">
          {t('全部目标', 'All goals')}
        </a>
      }
      padded={false}
      headRule={false}
      data-testid="today-goals"
    >
      {list.length === 0 ? (
        <p className="today-note px-4 pb-4">
          {t(
            '还没有目标。在对话里说出想达成的结果，智能体会拟一个计划给你确认。',
            'No goals yet. Say the outcome you want in a chat, and your agent drafts a plan for you to confirm.',
          )}
        </p>
      ) : (
        <>
          <div className="today-strip">
            <StatusStrip
              label={title}
              items={goalStrip(list, waitsOnReader, href, t)}
              testId="today-goal-strip"
            />
            {more !== null ? <p className="today-note">{more}</p> : null}
          </div>
          {open.length > 0 ? (
            <ul
              className="today-goal-list"
              aria-label={t('没结束的目标', 'Open goals')}
              data-testid="today-goal-list"
            >
              {open.map((goal) => (
                <OpenGoal key={goal.id} goal={goal} waits={waitsOnReader(goal)} />
              ))}
            </ul>
          ) : null}
        </>
      )}
    </DashboardCard>
  );
}

type GoalTest = (goal: GoalRunWire) => boolean;

/** The goals still open, the ones that wait on the person first, then the latest to move. */
function openGoals(goals: readonly GoalRunWire[], waits: GoalTest): GoalRunWire[] {
  return goals
    .filter((goal) => !isTerminalGoalStatus(goal.status))
    .sort((a, b) => Number(waits(b)) - Number(waits(a)) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, OPEN_GOALS);
}

/** One open goal: what it is for, how many of its steps are over, and how it stands. */
function OpenGoal({ goal, waits }: { readonly goal: GoalRunWire; readonly waits: boolean }) {
  const t = useT();
  const { done, total } = goalStepProgress(goal);
  const status = deriveGoalRunStatus(goal);
  const style = statusChipStyle('goalRun', status);
  // GO19a-2: one that runs and waits on the person stands at a checkpoint.
  const atCheckpoint = waits && goal.status === 'running';
  const reason =
    goal.pauseReason !== null
      ? goalPauseReasonLabel(goal.pauseReason, t)
      : atCheckpoint
        ? t('等你决定', 'your decision')
        : null;
  // A pause the person does not have to answer asks nothing of them.
  const tone = goal.status === 'paused' && !waits ? 'neutral' : atCheckpoint ? 'warn' : style.tone;
  return (
    <li>
      <a href={hrefs.goal(goal.id)} className="today-goal" data-testid="today-goal">
        <span className="today-goal-text">
          <span className="today-goal-title truncate">{goal.statement}</span>
          <span className="today-goal-progress">
            {total > 0 ? (
              <>
                <span className="mini-bar" aria-hidden="true">
                  <span style={{ width: `${(done / total) * 100}%` }} />
                </span>
                <span className="tabular">
                  {t(`${done} / ${total} 步`, `${done} / ${total} steps`)}
                </span>
              </>
            ) : (
              <span>{t('还没有步骤', 'No steps yet')}</span>
            )}
            <span aria-hidden="true">·</span>
            <time dateTime={goal.updatedAt} title={formatDateTime(goal.updatedAt)}>
              {formatRelative(goal.updatedAt, t)}
            </time>
          </span>
        </span>
        <span className={`chip chip-s chip-${tone} today-goal-state`} data-status={status}>
          {labelText(style, t)}
          {reason !== null ? ` · ${reason}` : null}
        </span>
      </a>
    </li>
  );
}

function goalStrip(
  goals: readonly GoalRunWire[],
  waits: GoalTest,
  href: string,
  t: ReturnType<typeof useT>,
): StatusStripItem[] {
  let waiting = 0;
  let running = 0;
  let paused = 0;
  let done = 0;
  let ended = 0;
  for (const goal of goals) {
    if (waits(goal)) waiting += 1;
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
        ? groupChatsByDay(chats.state.data.filter((chat) => !isArchived(chat)))
            .flatMap((group) => group.chats.map((chat) => ({ chat, day: group.day })))
            .slice(0, RECENT_CHATS)
        : [],
    [chats.state],
  );
  // The end of a Turn reaches only the Chat's own page: 「正在回复」 is read again until it is over.
  const answering = recent.some(({ chat }) => chat.hasRunningTurn || chat.hasQueuedTurn);
  const { reload } = chats;
  useEffect(() => {
    if (!answering) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, OPEN_TURN_REFRESH_MS);
    return () => clearInterval(timer);
  }, [answering, reload]);
  const title = t('最近对话', 'Recent chats');
  return (
    <DashboardCard
      title={title}
      actions={
        <a href={hrefs.chats()} className="link-inline text-13">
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
          <ErrorBanner
            error={chats.state.error}
            title={t('无法加载最近对话', 'Could not load recent chats')}
            onRetry={() => void chats.reload()}
          />
        </div>
      ) : recent.length === 0 ? (
        <p className="today-note p-4">
          {t('还没有对话。在上面问一句就会开一个。', 'No chats yet. Ask above to start one.')}
        </p>
      ) : (
        <ul className="today-chat-list" aria-label={title}>
          {recent.map(({ chat, day }) => (
            <li key={chat.id}>
              <a href={hrefs.chat(chat.id)} className="today-chat-link">
                <span className="today-chat-title truncate">{chatTitle(chat, t)}</span>
                {chat.hasRunningTurn ? (
                  <span
                    className="today-chat-time chat-row-state chat-row-state-running"
                    data-testid="today-chat-running"
                  >
                    <span className="breathing-dot" aria-hidden="true" />
                    {t('正在回复', 'Replying')}
                  </span>
                ) : chat.hasQueuedTurn ? (
                  <span className="today-chat-time">{t('排队中', 'Waiting')}</span>
                ) : (
                  <time
                    className="today-chat-time"
                    dateTime={chat.lastActivityAt}
                    title={formatDateTime(chat.lastActivityAt)}
                  >
                    {day === 'yesterday'
                      ? chatDayLabel(day, t)
                      : chatListTime(chat.lastActivityAt, day, t)}
                  </time>
                )}
              </a>
            </li>
          ))}
        </ul>
      )}
    </DashboardCard>
  );
}
