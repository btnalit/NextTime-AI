import { useEffect, useMemo, useRef, useState } from 'react';
import { useFocusAfterRender } from '../hooks/useFocusAfterRender.js';
import { useMediaQuery } from '../hooks/useMediaQuery.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../hooks/useWorkspaceIdentity.js';
import { useWsStatus } from '../hooks/useWsStatus.js';
import type { AttachmentTransport } from '../lib/attachments.js';
import {
  type ToolRun,
  askAgainAt,
  chatThread,
  repliesByLastPart,
  replyTurn,
  singleToolRunTurns,
  turnOf,
  unstoredText,
} from '../lib/chat-thread.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { draftScope } from '../lib/drafts.js';
import {
  composerEvaluationContentStep,
  composerProbeHoldStep,
  composerRemoveUnstorableLabel,
  composerUncertainSendStep,
  composerUnstorableTextStep,
  describeError,
  unstorableCharacterOf,
} from '../lib/errors.js';
import { formatDateTime, formatDay } from '../lib/format.js';
import { useT } from '../lib/i18n.js';
import { hrefs } from '../lib/router.js';
import { loadChatListCollapsed, saveChatListCollapsed } from '../lib/shortcuts.js';
import { isTurnOpen } from '../lib/streaming-reducer.js';
import { goalRunIdsIn, latestGoalStatuses } from '../lib/system-status.js';
import { persistedToolCallIds } from '../lib/tool-call-record.js';
import type { WsClient } from '../lib/ws-client.js';
import { ToolCallGroupView } from './ToolCallRowView.js';
import { AdminAgentTargetsHint } from './chat/AdminAgentTargetsHint.js';
import { ChatFilesSheet, MessageFiles, TurnReadFiles } from './chat/ChatAttachmentViews.js';
import { ChatHeader } from './chat/ChatHeader.js';
import { ChatListPane } from './chat/ChatListPane.js';
import { ChatMessageRow } from './chat/ChatMessageRow.js';
import { AttachFileButton, DraftFiles } from './chat/ComposerAttachments.js';
import { LiveTurn, TurnEndAnnouncement } from './chat/LiveTurn.js';
import { AskAgainButton, ReplyActions } from './chat/MessageActions.js';
import { ChatModelHealthNotice, type RunningModelHealth } from './chat/ModelSwitcher.js';
import { ReplyLead } from './chat/ReplyLead.js';
import { TurnOutcomeControl, TurnProcedure } from './chat/TurnOutcomeControl.js';
import { TurnStoppedNote } from './chat/TurnStoppedNote.js';
import { useActionCards } from './chat/useActionCards.js';
import { useAttachmentDraft } from './chat/useAttachmentDraft.js';
import { useAutoFollow } from './chat/useAutoFollow.js';
import { useChatAttachments } from './chat/useChatAttachments.js';
import { useChatGoals } from './chat/useChatGoals.js';
import { useChatMessages } from './chat/useChatMessages.js';
import { useChatSummary } from './chat/useChatSummary.js';
import { useComposer } from './chat/useComposer.js';
import { useTurnAttributions } from './chat/useTurnAttributions.js';
import { Icon } from './kit/icon.js';
import { RouteLink } from './kit/route-link.js';
import { Textarea } from './kit/textarea.js';
import { Button } from './ui/Button.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { FollowPill } from './ui/FollowPill.js';
import { Kbd } from './ui/Kbd.js';
import { Notice } from './ui/Notice.js';
import { useToast } from './ui/Toast.js';

/** At or below this width one pane shows at a time (`styles/pages.css`): nothing to fold away. */
const SINGLE_PANE_QUERY = '(max-width: 960px)';

export interface ChatPageProps {
  readonly client: WsClient;
  readonly http: CapabilityCaller;
  readonly chatId: string;
  readonly onBack: () => void;
  /** Opens a different chat from the shared list pane (`chat/ChatListPane`) — console redesign
   *  P3-2, V3: the list stays on screen next to an open conversation, so picking another row here
   *  must navigate without first going back to the bare chats route. */
  readonly onSelectChat: (chatId: string) => void;
  /** S11 AA4c-3: a platform administrator in a trial workspace (`chat/ChatListPane`). */
  readonly adminAgent?: boolean;
  /** Absent when the reader cannot open an approval (`hooks/useCanOpen`): no entry leads there. */
  readonly onOpenApproval?: (actionRequestId: string) => void;
  readonly onOpenTask: (taskId: string) => void;
  /** S11 GO5e-2: opens a goal's page from its card or a milestone line in this chat. */
  readonly onOpenGoal: (goalRunId: string) => void;
  /** C-005: how files go up and come down (`HttpClient`). Absent, the page offers no files and
   *  reads none — the message box is as before. */
  readonly attachments?: AttachmentTransport;
}

/**
 * components/ChatPage: the conversation (design doc §7.6; S1.8 deliverables 1 and 4). The bulk of
 * this page's own state and effects moved out to `components/chat/*` hooks (console redesign P1) —
 * `useChatSummary` (the chat row, restore), `useChatMessages` (the `WsClient.subscribeChat` feed),
 * `useAutoFollow` (W3 scroll-follow), `useActionCards` (inline approval-card decisions), and
 * `useComposer` (the message box) — each documents its own slice; this file wires them together and
 * owns the JSX. Still imports `components/ui/*` for `ErrorBanner`/`Notice`/`Button`/`FollowPill`/
 * `Kbd`/`Toast` (no kit equivalent exists yet for `FollowPill`, and `useToast` is the app-root
 * toast provider, out of scope to migrate here) — `scripts/guards/legacy-ui-importers.json` keeps
 * this file listed for that reason; the composer's own textarea now goes through `kit/textarea`
 * and the header's model select through `kit/select` (console redesign P3-2).
 *
 * Console redesign P3-2 (V3 "对话"): renders `chat/ChatListPane` beside the conversation — the
 * three-pane layout `docs/console-visual-p3-spec-2026-09-26.md` calls for — instead of the list
 * living only on `ChatListPage`'s own route; `onSelectChat` lets a row picked from that pane while
 * a chat is already open navigate directly to the new one.
 *
 * The list folds away from the conversation (its own button) and back (the header's), as the
 * sidebar does, and the choice is kept in this browser. Only here: on the chats route the list is
 * the page, so 返回对话列表 always shows it.
 *
 * S6-A (console-completion-plan §5.1): the chat's own row (`chat` — title, `archivedAt`) comes
 * from `list_chats{includeArchived: true}` and is kept current by `chat.metadata` /
 * pushes and by the header's own rename / archive / restore results (`useChatSummary`). An
 * archived chat is read-only *here*: the composer is disabled with a 恢复 Restore note. The kernel
 * does not refuse `send_chat_message` on an archived chat (`sendChatMessage` only checks access),
 * so this is a client-side rule — restoring is one click away.
 */
export function ChatPage({
  client,
  http,
  chatId,
  onBack,
  onSelectChat,
  onOpenApproval,
  onOpenTask,
  onOpenGoal,
  adminAgent,
  attachments,
}: ChatPageProps) {
  const t = useT();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const toast = useToast();
  const [sendError, setSendError] = useState<unknown | null>(null);

  const wsStatus = useWsStatus(client);

  const chatSummary = useChatSummary(client, chatId);
  const { messages, turn, setTurn, caughtUp, subscribeError } = useChatMessages(
    client,
    chatId,
    chatSummary.setChat,
    setSendError,
  );
  const follow = useAutoFollow(messages, turn);
  const actionCards = useActionCards(client, http, messages, toast, t, permissions);
  const latestGoalStatus = useMemo(() => latestGoalStatuses(messages), [messages]);
  const goalRunIds = useMemo(() => goalRunIdsIn(messages), [messages]);
  const goals = useChatGoals(http, goalRunIds);
  // S10 E1: the per-Turn outcome line goes under each Turn's last assistant reply.
  const { principalId: viewerId, role } = useWorkspaceIdentity(http);
  // C-005: the chat's files, and the ones the message being written carries.
  const chatFiles = useChatAttachments(http, client, chatId, attachments !== undefined);
  const fileDraft = useAttachmentDraft(
    http,
    attachments,
    chatId,
    viewerId,
    chatFiles,
    t,
    (tone, text) => toast.push({ tone, title: text }),
  );
  const [filesOpen, setFilesOpen] = useState(false);
  const composer = useComposer(
    client,
    chatId,
    turn.status,
    chatSummary.archived,
    setTurn,
    setSendError,
    follow.setFollow,
    viewerId === null ? null : draftScope(viewerId, chatId),
    messages,
    { ids: fileDraft.readyIds, waiting: fileDraft.waiting, sent: fileDraft.sent },
  );

  // UX P3-3 on #1023: a send the dropped connection refused says so until the page is connected
  // again — then the note is stale (the page reconnected by itself, as it said) and goes. Not a
  // send the connection closed under (legacy 673): that one may have run, and reconnecting does
  // not say whether it did.
  const sendUncertain = composer.sendUncertain;
  useEffect(() => {
    if (wsStatus !== 'connected' || sendUncertain) return;
    setSendError((current: unknown) =>
      current !== null && describeError(current).code === 'connection_closed' ? null : current,
    );
  }, [wsStatus, sendUncertain]);

  const turnAttributions = useTurnAttributions(http, chatId, turn.status);
  const replies = useMemo(() => repliesByLastPart(messages), [messages]);
  const latestReply = useMemo(() => Math.max(...replies.keys()), [replies]);

  // The history as the thread draws it (`lib/chat-thread`): a Turn's tool calls stand inside the
  // reply they led to, and the running Turn's inside its live one. A call is persisted as it ends:
  // its live row goes once the record has arrived.
  const runningTurnId = turn.status === 'running' ? turn.turnId : null;
  const { blocks, liveTools } = useMemo(
    () => chatThread(messages, runningTurnId),
    [messages, runningTurnId],
  );
  const singleRunTurns = useMemo(() => singleToolRunTurns(blocks), [blocks]);
  const persistedIds = useMemo(() => persistedToolCallIds(messages), [messages]);
  const liveToolCalls = turn.toolCalls.filter((row) => !persistedIds.has(row.toolCallId));
  const liveText = useMemo(
    () => unstoredText(turn.streamingText, messages, turn.turnId),
    [turn.streamingText, messages, turn.turnId],
  );
  const lastBlock = blocks.at(-1);
  const liveContinues =
    lastBlock !== undefined && runningTurnId !== null && replyTurn(lastBlock) === runningTurnId;
  // Its reply is in the history and nothing has come since: the Turn is about to end.
  const liveIdle =
    liveContinues && liveTools === null && liveToolCalls.length === 0 && liveText === '';
  // The Turns stopped from this page: only of those does it know who stopped them.
  const [stoppedHere, setStoppedHere] = useState<ReadonlySet<string>>(new Set());

  function stop(): void {
    const { turnId } = turn;
    if (turnId !== null) setStoppedHere((current) => new Set(current).add(turnId));
    void composer.handleStop();
  }

  function toolGroup(tools: ToolRun) {
    const attribution = tools.turnId ? turnAttributions.byTurn.get(tools.turnId) : undefined;
    const whole = attribution !== undefined && singleRunTurns.has(attribution.id);
    return (
      <ToolCallGroupView
        records={tools.records}
        http={http}
        turnId={tools.turnId}
        startedAt={whole ? attribution.startedAt : null}
        endedAt={whole ? attribution.endedAt : null}
      />
    );
  }

  // Batch 13b. Nothing can be sent into an archived chat, so nothing is put into its box either.
  const onWrite = chatSummary.archived ? undefined : composer.write;
  const lastSent = useMemo(() => askAgainAt(blocks), [blocks]);
  /** The last message once more, at the one place that offers it. */
  function askAgainFrom(blockKey: string): (() => void) | undefined {
    if (!caughtUp || lastSent?.blockKey !== blockKey) return undefined;
    const { message } = lastSent;
    if (!composer.canAskAgain(message.text)) return undefined;
    // Its files stay in the chat, and only the agent of who sent them may read them.
    const ofViewer = turnAttributions.byTurn.get(message.turnId ?? '')?.startedBy === viewerId;
    if (!ofViewer && (chatFiles.byMessage.get(message.id)?.length ?? 0) > 0) return undefined;
    return () => composer.askAgain(message.text);
  }

  const canAlwaysAllow = can('set_auto_approved_action_kind') !== false;
  const canDecide = can('approve') !== false && can('reject') !== false;
  // #530 必修 3: the model the next Turn runs, when its provider is not known to work.
  const [runningModel, setRunningModel] = useState<RunningModelHealth | null>(null);
  const singlePane = useMediaQuery(SINGLE_PANE_QUERY);
  const [listCollapsed, setListCollapsed] = useState(loadChatListCollapsed);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const focusAfterRender = useFocusAfterRender();
  // Each button takes itself off the screen, so focus goes to the one that undoes it.
  function collapseList(collapsed: boolean): void {
    saveChatListCollapsed(collapsed);
    setListCollapsed(collapsed);
    focusAfterRender(() =>
      workspaceRef.current?.querySelector<HTMLElement>(
        `[data-testid="${collapsed ? 'chat-list-expand' : 'chat-list-collapse'}"]`,
      ),
    );
  }
  const listFolded = listCollapsed && !singlePane;
  const { chat, archived } = chatSummary;
  const agentKind = chat?.agentKind ?? 'entry';
  // A person puts files only into their own entry chats (the kernel's upload route).
  const canAttach = attachments !== undefined && agentKind !== 'admin_agent' && !archived;

  return (
    <div className="chat-page" data-testid="chat-page">
      <div
        className="chat-workspace"
        data-active-pane="conversation"
        data-list-collapsed={listFolded || undefined}
        ref={workspaceRef}
      >
        <ChatListPane
          client={client}
          selectedChatId={chatId}
          onSelectChat={onSelectChat}
          adminAgent={adminAgent}
          {...(singlePane ? {} : { onCollapse: () => collapseList(true) })}
        />
        <div className="chat-conversation-pane">
          <ChatHeader
            client={client}
            http={http}
            chat={chat}
            lookupFailed={chatSummary.chatLookupFailed}
            turnStatus={turn.status}
            stopBusy={composer.busy}
            onBack={onBack}
            {...(listFolded ? { onExpandList: () => collapseList(false) } : {})}
            onStop={stop}
            onChatChanged={chatSummary.onChatChanged}
            toolCallCount={turn.toolCalls.length}
            onRunningModel={setRunningModel}
            // C-005 AT3: whether an image can be uploaded follows the model the next Turn runs
            // (`model_no_vision`): a switch saved here reads the limits again.
            {...(attachments !== undefined ? { onModelChosen: chatFiles.reloadLimits } : {})}
            files={
              attachments !== undefined && chatFiles.list.length > 0 ? (
                <Button
                  variant="ghost"
                  size="s"
                  icon="paperclip"
                  onClick={() => setFilesOpen(true)}
                  data-testid="chat-files-open"
                >
                  {t(`附件 ${chatFiles.list.length}`, `Files ${chatFiles.list.length}`)}
                </Button>
              ) : undefined
            }
          />
          {attachments !== undefined ? (
            <ChatFilesSheet
              open={filesOpen}
              onOpenChange={setFilesOpen}
              http={http}
              attachments={chatFiles.list}
              viewerId={viewerId}
              owner={role.role === 'owner'}
              transport={attachments}
              onChanged={(attachment) => {
                chatFiles.upsert(attachment);
                chatFiles.reloadLimits();
              }}
            />
          ) : null}

          <div className="chat-scroll" ref={follow.scrollRef} onScroll={follow.onScroll}>
            <div className="chat-thread" data-testid="chat-thread" ref={follow.threadRef}>
              {subscribeError !== null ? (
                <ErrorBanner
                  error={subscribeError}
                  title={t('无法打开对话', 'Could not open this chat')}
                />
              ) : null}
              {!caughtUp && subscribeError === null ? (
                <p className="chat-empty">{t('正在加载历史…', 'Loading history…')}</p>
              ) : null}
              {caughtUp && messages.length === 0 && !isTurnOpen(turn.status) ? (
                <p className="chat-empty" data-testid="chat-empty">
                  {agentKind === 'admin_agent'
                    ? t(
                        '还没有消息。问管理员智能体点什么——它在这个试验工作区里申请接入系统、试跑 Worker、试做改动，再向你选的目标工作区提出管理员提案。连接要由你录入凭证来完成；Worker 要做的动作照常走审批，要人批准的会等你。这两样都会出现在这个对话里。',
                        'No messages yet. Ask the admin agent something — in this trial workspace it asks to connect systems, tries Workers out and tries changes, then proposes them to the target workspaces you chose as an admin proposal. You complete each connection by entering its credential; what a Worker wants to do goes through approval as usual, and anything that needs a person waits for you. Both show up in this chat.',
                      )
                    : t(
                        '还没有消息。问入口 agent 点什么——它可以观察系统、提出动作并委派给 Worker。',
                        'No messages yet. Ask the entry agent something — it can observe systems, propose actions and delegate to Workers.',
                      )}
                </p>
              ) : null}
              {blocks.map((block) => {
                const turnId = turnOf(block);
                const attribution = turnId ? turnAttributions.byTurn.get(turnId) : undefined;
                const stopped = attribution?.status === 'interrupted';
                const message = block.kind === 'message' ? block.message : null;
                const parts = message === null ? undefined : replies.get(message.sequence);
                const ofReply = parts === undefined ? undefined : attribution;
                const askAgain = askAgainFrom(block.key);
                const note =
                  attribution !== undefined &&
                  stopped &&
                  block.endsTurn &&
                  message?.role !== 'system' ? (
                    <TurnStoppedNote
                      turn={attribution}
                      byYou={stoppedHere.has(attribution.id)}
                      replied={message?.role === 'assistant'}
                    />
                  ) : null;
                return (
                  <div
                    key={block.key}
                    className="thread-block"
                    data-continued={block.continued || undefined}
                    data-latest-reply={message?.sequence === latestReply || undefined}
                  >
                    {block.newDay !== null ? (
                      <div className="thread-day" title={formatDateTime(block.newDay)}>
                        <span data-volatile="">{formatDay(block.newDay, t)}</span>
                      </div>
                    ) : null}
                    {block.kind === 'tools' ? (
                      <div className="message message-tools">
                        {block.continued ? null : (
                          <ReplyLead
                            agentKind={agentKind}
                            state={stopped ? 'stopped' : undefined}
                            at={attribution?.startedAt ?? undefined}
                          />
                        )}
                        {toolGroup(block.tools)}
                      </div>
                    ) : (
                      <ChatMessageRow
                        message={block.message}
                        http={http}
                        pushes={client}
                        actionStatusOverrides={actionCards.actionStatusOverrides}
                        latestActionStatus={actionCards.latestActionStatus}
                        cardErrors={actionCards.cardErrors}
                        canAlwaysAllow={canAlwaysAllow}
                        canDecide={canDecide}
                        viewerId={viewerId}
                        onApprove={actionCards.handleApprove}
                        onReject={actionCards.handleReject}
                        onOpenApproval={onOpenApproval}
                        onOpenTask={onOpenTask}
                        latestGoalStatus={latestGoalStatus}
                        goals={goals}
                        onOpenGoal={onOpenGoal}
                        agentKind={agentKind}
                        tools={block.tools ? toolGroup(block.tools) : undefined}
                        continued={block.continued}
                        stopped={stopped}
                        onWrite={onWrite}
                      />
                    )}
                    {attachments !== undefined && message?.role === 'user' ? (
                      <MessageFiles
                        attachments={chatFiles.byMessage.get(message.id) ?? []}
                        viewerId={viewerId}
                        transport={attachments}
                      />
                    ) : null}
                    {ofReply && ofReply.usedAttachments.length > 0 ? (
                      <TurnReadFiles used={ofReply.usedAttachments} />
                    ) : null}
                    {note !== null && message?.role === 'user' && attribution?.startedAt ? (
                      // Stopped before it wrote or did anything: the note is all of its reply.
                      <div className="message message-notice">
                        <ReplyLead agentKind={agentKind} state="stopped" />
                        {note}
                      </div>
                    ) : (
                      note
                    )}
                    {parts !== undefined &&
                    (turnId === null || turnId !== turn.turnId || !isTurnOpen(turn.status)) ? (
                      <>
                        {ofReply ? <TurnProcedure turn={ofReply} /> : null}
                        <ReplyActions
                          parts={parts}
                          turnId={turnId}
                          stopped={stopped}
                          onWrite={onWrite}
                          onAskAgain={askAgain}
                        >
                          {ofReply ? (
                            <TurnOutcomeControl
                              http={http}
                              turn={ofReply}
                              viewerId={viewerId}
                              onChanged={turnAttributions.apply}
                              onError={(title, description) =>
                                toast.push({ tone: 'danger', title, description })
                              }
                            />
                          ) : null}
                        </ReplyActions>
                      </>
                    ) : askAgain ? (
                      <AskAgainButton onAskAgain={askAgain} />
                    ) : null}
                  </div>
                );
              })}

              {turn.status === 'running' && !liveIdle ? (
                <div className="thread-block" data-continued={liveContinues || undefined}>
                  <LiveTurn
                    http={http}
                    agentKind={agentKind}
                    text={liveText}
                    tools={liveTools}
                    rows={liveToolCalls}
                    paused={turn.streamPaused}
                    continued={liveContinues}
                  />
                </div>
              ) : null}
              {turn.status === 'queued' ? (
                // Legacy 1180. Not which chat it waits for: others may read this one.
                <div className="chat-queued">
                  <Icon name="clock" size="s" />
                  <output data-testid="chat-queued">
                    {agentKind === 'admin_agent'
                      ? t(
                          '排队中：管理员智能体正在处理另一个对话，答完后自动开始，不用重发。',
                          'Waiting: the admin agent is on another chat. This one starts by itself when it finishes; no need to send again.',
                        )
                      : t(
                          '排队中：智能体正在处理另一个对话，答完后自动开始，不用重发。',
                          'Waiting: the agent is on another chat. This one starts by itself when it finishes; no need to send again.',
                        )}
                  </output>
                  <Button variant="secondary" size="s" onClick={stop} disabled={composer.busy}>
                    {t('取消排队', 'Stop waiting')}
                  </Button>
                </div>
              ) : null}
              <TurnEndAnnouncement status={turn.status} />
              <div ref={follow.sentinelRef} aria-hidden data-testid="chat-bottom-sentinel" />
            </div>
            {!follow.following ? (
              <div className="chat-thread chat-thread-pill">
                {/* Same anchoring as the former `.jump-latest` button (pages.css `.follow-pill-anchor`). */}
                <div className="follow-pill-anchor">
                  <FollowPill
                    count={follow.unseen}
                    onClick={follow.jumpToLatest}
                    testId="follow-pill"
                  />
                </div>
              </div>
            ) : null}
          </div>

          <div className="composer-wrap">
            <ChatModelHealthNotice running={runningModel} />
            <form className="composer" onSubmit={composer.handleSubmit}>
              {/* S11 AA4e (UX P3-3 on #947): inside the composer, so it lines up with the input. */}
              {agentKind === 'admin_agent' && !archived ? (
                <AdminAgentTargetsHint http={http} />
              ) : null}
              {archived && chat ? (
                <Notice tone="info" testId="chat-archived-notice">
                  <span className="row-wrap">
                    <span>
                      {t('已归档：这个对话是只读的。', 'Archived — this chat is read-only.')}
                    </span>
                    <Button
                      variant="secondary"
                      size="s"
                      onClick={() => void chatSummary.restore(chat)}
                      loading={chatSummary.restoringId === chat.id}
                      data-testid="chat-composer-restore"
                    >
                      {t('恢复', 'Restore')}
                    </Button>
                  </span>
                </Notice>
              ) : null}
              {/* Legacy 334: U+0000 in what the person typed is named as the message, not the
                  wire param `text`, and without the note about an agent's call. S10 E3-1c: so is
                  the evaluation seal's refusal, which here only ever stops the message; E3-2c: and
                  its pause of the person's own agents. */}
              {sendError !== null ? (
                <ErrorBanner
                  error={sendError}
                  tone={composer.sendUncertain ? 'warn' : 'danger'}
                  title={
                    composer.sendUncertain
                      ? t('不确定消息发出没有', 'Not sure the message went out')
                      : undefined
                  }
                  overrides={{
                    ...(composer.sendUncertain
                      ? {
                          timeout: composerUncertainSendStep(t, composer.resendable),
                          connection_closed: composerUncertainSendStep(t, composer.resendable),
                        }
                      : {}),
                    // Legacy 849: what the draft still holds, else what the refusal named.
                    unstorable_text: composerUnstorableTextStep(
                      t,
                      composer.hasUnstorableChar,
                      composer.unstorableCharacter ??
                        unstorableCharacterOf(describeError(sendError).message) ??
                        'nul',
                    ),
                    evaluation_content_withheld: composerEvaluationContentStep(t),
                    evaluation_probe_hold: composerProbeHoldStep(t),
                  }}
                  action={
                    // Legacy 673: the same text again, under the same key — safe to press.
                    composer.resendable ? (
                      <Button
                        variant="secondary"
                        size="s"
                        disabled={wsStatus !== 'connected' || composer.busy}
                        title={
                          wsStatus !== 'connected'
                            ? t('等连接恢复后再发', 'Wait for the connection to come back')
                            : undefined
                        }
                        onClick={composer.resend}
                      >
                        {t('再发一次', 'Send again')}
                      </Button>
                    ) : // Legacy 335: the character is in the draft, so the page can take it out.
                    describeError(sendError).code === 'unstorable_text' &&
                      composer.hasUnstorableChar ? (
                      <Button
                        variant="secondary"
                        size="s"
                        data-testid="composer-remove-unstorable"
                        onClick={() => {
                          const nul = composer.unstorableCharacter === 'nul';
                          const removed = composer.removeUnstorableChars();
                          toast.push({
                            tone: 'ok',
                            title: nul
                              ? t(
                                  `已移除 ${removed} 个看不见的字符`,
                                  `Removed ${removed} invisible character${removed === 1 ? '' : 's'}`,
                                )
                              : t(
                                  `已移除 ${removed} 个存不了的字符`,
                                  `Removed ${removed} character${removed === 1 ? '' : 's'} that could not be stored`,
                                ),
                            description: t(
                              '消息还没有发出，检查一遍后再发送。',
                              'The message has not been sent; check it, then send it.',
                            ),
                          });
                        }}
                      >
                        {composerRemoveUnstorableLabel(t, composer.unstorableCharacter ?? 'nul')}
                      </Button>
                    ) : describeError(sendError).code === 'evaluation_probe_hold' &&
                      can('list_eval_seal_holds') === true ? (
                      // #838 UX P3: whoever can see the pauses goes straight to them.
                      <RouteLink
                        href={hrefs.evaluation()}
                        className="link-inline"
                        testId="composer-probe-hold-open"
                      >
                        {t('去「治理 → 评测」查看暂停', 'See the pause under Govern → Evaluation')}
                      </RouteLink>
                    ) : undefined
                  }
                />
              ) : null}
              <DraftFiles
                draft={fileDraft}
                textEmpty={composer.composerText.trim() === ''}
                transport={attachments}
              />
              <div
                className="composer-box"
                onDragOver={(event) => {
                  if (canAttach && event.dataTransfer.types.includes('Files')) {
                    event.preventDefault();
                  }
                }}
                onDrop={(event) => {
                  if (!canAttach || event.dataTransfer.files.length === 0) return;
                  event.preventDefault();
                  if (!composer.composerDisabled) {
                    fileDraft.add(Array.from(event.dataTransfer.files));
                  }
                }}
              >
                {canAttach ? (
                  <AttachFileButton
                    limits={chatFiles.limits}
                    limitsFailed={chatFiles.loadError !== null && chatFiles.limits === null}
                    disabled={composer.composerDisabled}
                    onPick={fileDraft.add}
                  />
                ) : null}
                <Textarea
                  ref={composer.textareaRef}
                  value={composer.composerText}
                  onChange={(event) => composer.setComposerText(event.target.value)}
                  onKeyDown={composer.handleComposerKeyDown}
                  placeholder={
                    archived
                      ? t('已归档', 'Archived')
                      : turn.status === 'queued'
                        ? t('这条消息在排队…', 'Your message is waiting…')
                        : composer.composerDisabled
                          ? t('等待本轮结束…', 'Waiting for the current turn to finish…')
                          : t('输入消息…', 'Message…')
                  }
                  disabled={composer.composerDisabled}
                  aria-label="Message"
                />
                {/* ux-lint-allow-disabled: the composer is empty, the banner above it says why it is
                    closed, or the line above the box says a file is still being checked. */}
                <Button
                  type="submit"
                  variant="primary"
                  size="s"
                  icon="send"
                  iconOnly
                  aria-label={t('发送', 'Send')}
                  title={
                    fileDraft.waiting
                      ? t('等文件检查完再发送', 'Wait until the files are checked')
                      : undefined
                  }
                  disabled={
                    composer.composerDisabled ||
                    composer.composerText.trim().length === 0 ||
                    fileDraft.waiting
                  }
                  loading={composer.busy && !isTurnOpen(turn.status)}
                />
              </div>
              <div className="composer-hint">
                <span>
                  <Kbd>Enter</Kbd> {t('发送', 'Send')} · <Kbd>Shift</Kbd> + <Kbd>Enter</Kbd>{' '}
                  {t('换行', 'New line')}
                </span>
                <span>
                  {t(
                    '执行类动作都会先经你审批',
                    'Actions that execute something always wait for your approval',
                  )}
                </span>
                <span className="mono" title={chatId} data-volatile="">
                  {chatId.slice(0, 8)}
                </span>
                {turn.status === 'running' ? (
                  <Button
                    variant="secondary"
                    size="s"
                    className="composer-stop"
                    onClick={stop}
                    disabled={composer.busy}
                  >
                    {t('停止本轮', 'Stop this turn')}
                  </Button>
                ) : null}
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
