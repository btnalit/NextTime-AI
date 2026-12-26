import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useChatChangeListener } from '../../hooks/useChatUpdates.js';
import { byData, useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import { useResource } from '../../hooks/useResource.js';
import { type ChatSummary, chatTitle, isArchived, spliceChat } from '../../lib/chat-lifecycle.js';
import {
  chatDayLabel,
  chatListInstant,
  chatListTime,
  groupChatsByDay,
} from '../../lib/chat-list.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { readOpenAdminAgentChat } from '../../lib/router.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { FilterSearch } from '../kit/filter-bar.js';
import { Icon } from '../kit/icon.js';
import { InfoLabel, InfoTip } from '../kit/info-tip.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { Tabs } from '../kit/tabs.js';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../kit/tooltip.js';
import { ChatArchiveConfirm } from './ChatArchiveConfirm.js';
import { ChatLifecycleActions, useRestoreChat } from './ChatLifecycleActions.js';
import { ChatRenameForm } from './ChatRenameForm.js';

export type ChatListFilter = 'active' | 'archived';

export interface ChatListPaneProps {
  /** The WS client — `list_chats` / `new_chat` / `archive_chat` / `unarchive_chat` /
   *  `rename_chat` are `chat`-group capabilities (WS-eligible). */
  readonly client: CapabilityCaller;
  /** The currently open chat, if any — highlights its row and lets the pane know it is being
   *  rendered alongside an open conversation (console redesign P3-2, V3): the same pane is shared
   *  by `ChatListPage` (no chat open, `selectedChatId` omitted) and `ChatPage` (a chat open). */
  readonly selectedChatId?: string | null;
  /** What the open chat's own page knows of it (its Turn's state, its title): the list is read
   *  again when this changes. */
  readonly selectedChatRevision?: string;
  readonly onSelectChat: (chatId: string) => void;
  /** S11 AA4c-3: a platform administrator in a trial workspace — the pane offers 新管理员对话, and
   *  `#/work/chats?open=admin_agent` (the 管理员智能体 page's 打开管理员对话) opens their latest
   *  admin agent Chat here, or starts one when they have none. */
  readonly adminAgent?: boolean;
  /** Folds this pane away beside the open chat (`ChatPage`, above 960px) — absent, no button. */
  readonly onCollapse?: () => void;
  /** The location hash at mount (defaults to `window.location.hash`). */
  readonly initialHash?: string;
}

/** The reader's admin agent Chat to open: the active one with the latest activity. */
function latestAdminAgentChat(chats: readonly ChatSummary[]): ChatSummary | undefined {
  let latest: ChatSummary | undefined;
  for (const chat of chats) {
    if (chat.agentKind !== 'admin_agent' || isArchived(chat)) continue;
    if (latest === undefined || chat.lastActivityAt > latest.lastActivityAt) latest = chat;
  }
  return latest;
}

/** What the collapse and expand buttons control (`aria-controls`); one pane is on a page. */
export const CHAT_LIST_PANE_ID = 'chat-list-pane';

/** How often the list is read again while one of its Chats is being answered or waits. */
const OPEN_TURN_REFRESH_MS = 5_000;

/**
 * components/chat/ChatListPane (console redesign P3-2; rows and groups of batch 13c,
 * docs/console/chat-design-2026-12-24.md §10.4): the list column beside the conversation, on both
 * the chats route and an open chat's. Owns its own `list_chats` load, the 进行中/已归档 split, a
 * client-side title search, and the rename/archive/restore a row offers. The chats stand under the
 * day they were last active (`lib/chat-list`); a row is one line — title and time — with a second
 * one only where there is something to say about the chat now.
 */
export function ChatListPane({
  client,
  selectedChatId,
  selectedChatRevision,
  onSelectChat,
  adminAgent = false,
  onCollapse,
  initialHash,
}: ChatListPaneProps) {
  const t = useT();
  const ListTitle = selectedChatId ? 'h2' : 'h1';
  const groupId = useId();
  const load = useCallback(
    () =>
      client
        .call<{ items: readonly ChatSummary[] }>('list_chats', { includeArchived: true })
        .then((page) => page.items),
    [client],
  );
  const chats = useResource(load);
  const [filter, setFilter] = useState<ChatListFilter>('active');
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<unknown | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<ChatSummary | null>(null);
  const paneRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const focusAfterRender = useFocusAfterRender();

  const all = chats.state.status === 'ready' ? chats.state.data : undefined;
  const split = useMemo(() => {
    const active: ChatSummary[] = [];
    const archived: ChatSummary[] = [];
    for (const chat of all ?? []) (isArchived(chat) ? archived : active).push(chat);
    return { active, archived };
  }, [all]);
  // A Turn's start and end reach only the Chat's own page, so 「正在回复」 and 「排队中」 are read again
  // until no Chat here has either. A read that fails leaves the list as it is.
  const hasOpenTurn = split.active.some((chat) => chat.hasRunningTurn || chat.hasQueuedTurn);
  const { mutate } = chats;
  const latestRead = useRef(0);
  const readAgain = useCallback((): void => {
    latestRead.current += 1;
    const read = latestRead.current;
    load().then(
      (list) => {
        if (read === latestRead.current) mutate(() => list);
      },
      () => {},
    );
  }, [load, mutate]);
  useEffect(() => {
    if (!hasOpenTurn) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') readAgain();
    }, OPEN_TURN_REFRESH_MS);
    return () => clearInterval(timer);
  }, [hasOpenTurn, readAgain]);
  // The open Chat's page hears at once that a Turn began or ended there, or that it got its title.
  const readRevision = useRef(selectedChatRevision);
  useEffect(() => {
    if (readRevision.current === selectedChatRevision) return;
    readRevision.current = selectedChatRevision;
    readAgain();
  }, [selectedChatRevision, readAgain]);
  const byFilter = filter === 'active' ? split.active : split.archived;
  const query = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      query === ''
        ? byFilter
        : byFilter.filter((chat) => chatTitle(chat, t).toLowerCase().includes(query)),
    [byFilter, query, t],
  );

  // 新对话 is the shell's (the sidebar header, the ≤960px top bar); this one starts only the admin
  // agent's chat.
  async function startAdminAgentChat(): Promise<void> {
    setCreating(true);
    setCreateError(null);
    try {
      const chat = await client.call<ChatSummary>('new_chat', { agentKind: 'admin_agent' });
      onSelectChat(chat.id);
    } catch (err) {
      setCreateError(err);
    } finally {
      setCreating(false);
    }
  }

  // 打开管理员对话 (`?open=admin_agent`): once, when the list has loaded.
  const [openAdminAgent] = useState(
    () => adminAgent && readOpenAdminAgentChat(initialHash ?? window.location.hash),
  );
  const opened = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: acts once, on the first loaded list
  useEffect(() => {
    if (!openAdminAgent || opened.current || all === undefined) return;
    opened.current = true;
    const latest = latestAdminAgentChat(all);
    if (latest !== undefined) onSelectChat(latest.id);
    else void startAdminAgentChat();
  }, [openAdminAgent, all]);

  const onChanged = useCallback(
    (chat: ChatSummary): void => {
      // A read begun before this change would put the row back as it was.
      latestRead.current += 1;
      chats.mutate((list) => spliceChat(list, chat));
      setRenamingId((current) => (current === chat.id ? null : current));
    },
    [chats.mutate],
  );
  // The rename form takes itself off the screen: focus goes back to the button that opened it.
  function endRename(chat: ChatSummary): void {
    setRenamingId(null);
    focusAfterRender(() =>
      byData(listRef.current, '[data-chat-id]', 'chatId', chat.id)?.querySelector<HTMLElement>(
        '[data-testid="chat-row-rename"]',
      ),
    );
  }
  // 遗留 57: an archive Undo toast fired from elsewhere reaches every currently-mounted listener —
  // see `hooks/useChatUpdates.tsx`'s own doc comment.
  useChatChangeListener(onChanged);
  // Archiving or restoring takes the row off this tab, and the focus on its button with it: to the
  // next row, or the one before where it was the last, or the tab once none is left.
  function onRowLeaves(chat: ChatSummary): void {
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-chat-id]') ?? [])];
    const at = rows.findIndex((row) => row.dataset.chatId === chat.id);
    const active = document.activeElement;
    if (at !== -1 && (active === document.body || rows[at]?.contains(active))) {
      const near = (rows[at + 1] ?? rows[at - 1])?.dataset.chatId;
      focusAfterRender(() =>
        near === undefined
          ? paneRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
          : byData(listRef.current, '[data-chat-id]', 'chatId', near),
      );
    }
    onChanged(chat);
  }
  const { restore, restoringId } = useRestoreChat(client, onRowLeaves);

  return (
    <aside
      ref={paneRef}
      className="chat-list-pane"
      id={CHAT_LIST_PANE_ID}
      aria-labelledby={`${groupId}-title`}
      data-testid="chat-list-pane"
    >
      <header className="chat-list-pane-header">
        <div className="chat-list-pane-title-row">
          {/* Legacy 668: beside an open chat the page's one h1 is that chat's title
              (`ChatHeader`); the list is a section of it. */}
          <ListTitle className="chat-list-pane-title" id={`${groupId}-title`}>
            {t('对话', 'Chats')}
          </ListTitle>
          {onCollapse !== undefined ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="s"
                    aria-label={t('收起对话列表', 'Collapse chat list')}
                    aria-expanded
                    aria-controls={CHAT_LIST_PANE_ID}
                    onClick={onCollapse}
                    data-testid="chat-list-collapse"
                  >
                    <Icon name="sidebar" size="s" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t('收起对话列表', 'Collapse chat list')}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : null}
        </div>
        {adminAgent ? (
          <span className="chat-list-admin-new">
            <Button
              size="s"
              className="chat-list-admin-start"
              onClick={() => void startAdminAgentChat()}
              disabled={creating}
              data-testid="new-admin-agent-chat"
            >
              {t('新管理员对话', 'New admin agent chat')}
            </Button>
            <InfoTip topic={t('管理员对话', 'admin agent chats')}>
              {t(
                '和你的管理员智能体开一段对话：它在这个试验工作区里试做改动，再向你选的目标工作区提出管理员提案',
                'Start a chat with your admin agent: it tries changes out in this trial workspace, then makes admin proposals to the target workspaces you chose',
              )}
            </InfoTip>
          </span>
        ) : null}
        <FilterSearch
          label={t('搜索对话', 'Search chats')}
          placeholder={t('搜索对话', 'Search chats')}
          value={search}
          onChange={setSearch}
        />
        <Tabs<ChatListFilter>
          ariaLabel="Filter chats"
          value={filter}
          onChange={setFilter}
          options={[
            {
              value: 'active',
              label: t('进行中', 'In progress'),
              count: all === undefined ? undefined : split.active.length,
              testId: 'chats-tab-active',
            },
            {
              value: 'archived',
              label: t('已归档', 'Archived'),
              count: all === undefined ? undefined : split.archived.length,
              testId: 'chats-tab-archived',
            },
          ]}
        />
      </header>

      {createError !== null ? (
        <ErrorBanner
          error={createError}
          title={t('无法创建管理员对话', 'Could not start an admin agent chat')}
          testId="chat-create-error"
        />
      ) : null}

      <div className="chat-list-pane-body">
        {chats.state.status === 'loading' ? (
          <SkeletonRows count={5} label="Loading chats" testId="chats-loading" />
        ) : chats.state.status === 'error' ? (
          <ErrorBanner
            error={chats.state.error}
            title={t('无法加载对话', 'Could not load chats')}
            onRetry={() => void chats.reload()}
            testId="chats-error"
          />
        ) : visible.length === 0 ? (
          query !== '' && byFilter.length > 0 ? (
            <EmptyState
              title={t('没有匹配的对话', 'No chat matches')}
              body={t('换个词，或清空搜索。', 'Try another word, or clear the search.')}
              testId="chats-no-match"
            />
          ) : filter === 'active' ? (
            <EmptyState
              title={t('还没有对话', 'No chats yet')}
              body={t(
                '开始一段对话——入口 agent 可以观察系统、提出动作并代表你派发 Worker。',
                'Start a conversation — the entry agent can observe systems, propose actions and spawn Workers on your behalf.',
              )}
              testId="chats-empty"
            />
          ) : (
            <EmptyState
              title={t('没有已归档的对话', 'No archived chats')}
              body={t(
                '归档只影响列表可见性；对话的 Turn、决定与溯源链保持可查。',
                'Archiving only hides a chat from the list; its Turns, decisions and provenance stay resolvable.',
              )}
              testId="chats-archived-empty"
            />
          )
        ) : (
          <>
            {chats.state.refreshError ? (
              <ErrorBanner error={chats.state.refreshError} onRetry={() => void chats.reload()} />
            ) : null}
            <div className="chat-groups" ref={listRef} data-testid="chats-list">
              {groupChatsByDay(visible).map((group) => (
                <section key={group.day} className="chat-group">
                  <p className="chat-group-name" id={`${groupId}-${group.day}`}>
                    {chatDayLabel(group.day, t)}
                  </p>
                  <ul className="chat-rows" aria-labelledby={`${groupId}-${group.day}`}>
                    {group.chats.map((chat) => {
                      const archived = isArchived(chat);
                      const selected = chat.id === selectedChatId;
                      const timeValue = chatListInstant(chat);
                      return (
                        <li
                          key={chat.id}
                          className={`chat-row-item${selected ? ' chat-row-item-selected' : ''}`}
                          data-testid="chat-row"
                          data-chat-id={chat.id}
                          aria-current={selected ? 'true' : undefined}
                          // Same interactive-<li> pattern `components/ui/DataList.tsx`'s `DataRow` uses
                          // (there via a ternary that happens to dodge biome's static check; every row
                          // here is unconditionally selectable, so there is no ternary to write).
                          // biome-ignore lint/a11y/noNoninteractiveTabindex: a selectable list row
                          tabIndex={0}
                          onClick={(event) => {
                            if (
                              (event.target as HTMLElement).closest(
                                'button, a, input, select, textarea',
                              )
                            ) {
                              return;
                            }
                            onSelectChat(chat.id);
                          }}
                          onKeyDown={(event) => {
                            if (event.target !== event.currentTarget) return;
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              onSelectChat(chat.id);
                            }
                          }}
                        >
                          {renamingId === chat.id ? (
                            <ChatRenameForm
                              client={client}
                              chat={chat}
                              onSaved={(updated) => {
                                onChanged(updated);
                                endRename(updated);
                              }}
                              onCancel={() => endRename(chat)}
                            />
                          ) : (
                            <>
                              <div className="chat-row-line1">
                                <span
                                  className={`data-row-title chat-row-title-text${chat.title === null ? ' text-3' : ''}`}
                                  title={chatTitle(chat, t)}
                                >
                                  {chatTitle(chat, t)}
                                </span>
                                <time
                                  className="chat-row-time text-3"
                                  title={formatDateTime(timeValue)}
                                  data-testid={
                                    archived ? 'chat-archived-at' : 'chat-last-activity-at'
                                  }
                                >
                                  {chatListTime(timeValue, group.day, t)}
                                </time>
                                <div className="chat-row-actions">
                                  <ChatLifecycleActions
                                    chat={chat}
                                    onRename={() => setRenamingId(chat.id)}
                                    onArchive={() => setArchiveTarget(chat)}
                                    onRestore={() => void restore(chat)}
                                    restoring={restoringId === chat.id}
                                    testIdPrefix="chat-row"
                                    iconOnly
                                  />
                                </div>
                              </div>
                              {archived ||
                              chat.hasRunningTurn ||
                              chat.hasQueuedTurn ||
                              chat.agentKind === 'admin_agent' ? (
                                <div className="chat-row-line2 text-3">
                                  {archived ? (
                                    <span className="row-wrap">
                                      <span
                                        className="chip chip-s chip-neutral"
                                        data-testid="chat-archived-chip"
                                      >
                                        {t('已归档', 'Archived')}
                                      </span>
                                      <span>
                                        {t('· 创建于', 'created')}{' '}
                                        <time title={formatDateTime(chat.createdAt)}>
                                          {formatRelative(chat.createdAt, t)}
                                        </time>
                                      </span>
                                    </span>
                                  ) : chat.hasRunningTurn ? (
                                    <span
                                      className="chat-row-state chat-row-state-running"
                                      data-testid="chat-running-chip"
                                    >
                                      <span className="breathing-dot" aria-hidden="true" />
                                      {t('正在回复', 'Replying')}
                                    </span>
                                  ) : chat.hasQueuedTurn ? (
                                    <InfoLabel
                                      className="chat-row-state"
                                      testId="chat-queued-chip"
                                      tip={t(
                                        '智能体正在处理另一个对话，答完后自动开始',
                                        'The agent is on another chat; this one starts by itself after it',
                                      )}
                                    >
                                      <Icon name="clock" size="s" />
                                      {t('排队中', 'Waiting')}
                                    </InfoLabel>
                                  ) : null}
                                  {chat.agentKind === 'admin_agent' ? (
                                    <InfoLabel
                                      className="chip chip-s chip-warn"
                                      testId="chat-admin-agent-chip"
                                      tip={t(
                                        '和你的管理员智能体的对话，只有你自己看得到',
                                        'A chat with your admin agent; only you can see it',
                                      )}
                                    >
                                      {t('管理员智能体', 'Admin agent')}
                                    </InfoLabel>
                                  ) : null}
                                </div>
                              ) : null}
                            </>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </div>
          </>
        )}
      </div>

      <ChatArchiveConfirm
        client={client}
        chat={archiveTarget}
        onChanged={onRowLeaves}
        onClose={() => setArchiveTarget(null)}
      />
    </aside>
  );
}
