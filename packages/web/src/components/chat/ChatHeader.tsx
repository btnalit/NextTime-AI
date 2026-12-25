import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import { type ChatSummary, chatTitle, isArchived } from '../../lib/chat-lifecycle.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { hrefs, navigate } from '../../lib/router.js';
import type { TurnStatus } from '../../lib/streaming-reducer.js';
import { TurnStatusBadge } from '../TurnStatusBadge.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../kit/dropdown-menu.js';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../kit/tooltip.js';
import { useTopBarSlots } from '../shell/top-bar-slots.js';
import { Button } from '../ui/Button.js';
import { useToast } from '../ui/Toast.js';
import { ChatArchiveConfirm } from './ChatArchiveConfirm.js';
import { useRestoreChat } from './ChatLifecycleActions.js';
import { CHAT_LIST_PANE_ID } from './ChatListPane.js';
import { ChatRenameForm } from './ChatRenameForm.js';

/** Where the top bar has no room for 附件 beside the title: it is in the 「⋯」 menu instead. */
const PHONE_QUERY = '(max-width: 480px)';

export interface ChatHeaderProps {
  /** The WS client — the `chat` group (rename / archive / unarchive). */
  readonly client: CapabilityCaller;
  /** The HTTP client — `get_workspace`, for the admin agent's targets (`useWorkspaceIdentity`). */
  readonly http: CapabilityCaller;
  readonly chatId: string;
  /** `null` while the chat row is still being looked up, or when it could not be (a chat the
   *  caller does not own is not in `list_chats`) — then no lifecycle actions are offered. */
  readonly chat: ChatSummary | null;
  /** `true` once the lookup failed — the title falls back to "对话 Chat" instead of blank. */
  readonly lookupFailed: boolean;
  readonly turnStatus: TurnStatus;
  /** Back to the chats route — absent where the list is on screen beside the chat. */
  readonly onBack?: () => void;
  /** Brings the folded chat list back (`ChatPage`) — present only while it is folded away. */
  readonly onExpandList?: () => void;
  /** The kernel's updated row after rename / archive / restore / undo — the page keeps it. */
  readonly onChatChanged: (chat: ChatSummary) => void;
  /** C-005: how many files the chat holds; 0 offers nothing. */
  readonly fileCount: number;
  readonly onOpenFiles: () => void;
}

/**
 * components/chat/ChatHeader (batch 13c, docs/console/chat-design-2026-12-24.md §10.4): one row — the
 * chat's title, which a press renames; what it is doing now (正在回复, 排队中) and what kind of chat
 * it is (管理员智能体, 已归档); 附件 and the 「⋯」 menu. Whose agent answers is said on each reply, the
 * workspace by the sidebar, and the model is chosen in the message box (`chat/Composer`).
 *
 * At ≤960px there is no second bar: the title and the menu stand in the shell's top bar
 * (`shell/top-bar-slots`), and only the rename form gets a row of its own.
 */
export function ChatHeader({
  client,
  http,
  chatId,
  chat,
  lookupFailed,
  turnStatus,
  onBack,
  onExpandList,
  onChatChanged,
  fileCount,
  onOpenFiles,
}: ChatHeaderProps) {
  const t = useT();
  const toast = useToast();
  const slots = useTopBarSlots();
  const phone = useMediaQuery(PHONE_QUERY);
  const [renaming, setRenaming] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<ChatSummary | null>(null);
  const { restore, restoringId } = useRestoreChat(client, onChatChanged);
  const { workspaceId } = useWorkspaceIdentity(http);
  const titleRef = useRef<HTMLButtonElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const archived = chat !== null && isArchived(chat);
  const title = chat ? chatTitle(chat, t) : lookupFailed ? t('对话', 'Chat') : ' ';
  // S11 AA4c-3: a chat with the reader's own 管理员智能体 (only they read it).
  const adminAgent = chat?.agentKind === 'admin_agent';
  const canOpen = useCanOpen();
  const filesLabel = t(`附件 ${fileCount}`, `Files ${fileCount}`);

  function endRename(): void {
    setRenaming(false);
    focusAfterRender(() => titleRef.current);
  }

  async function copyId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(chatId);
      toast.push({ tone: 'ok', title: t('已复制对话编号', 'Copied the chat id'), key: 'chat-id' });
    } catch {
      toast.push({
        tone: 'danger',
        title: t('没能复制对话编号', 'Could not copy the chat id'),
        description: chatId,
        key: 'chat-id',
      });
    }
  }

  const back =
    onBack !== undefined ? (
      <Button
        variant="ghost"
        size="s"
        icon="arrow-left"
        iconOnly
        aria-label={t('返回对话列表', 'Back to chats')}
        onClick={onBack}
        className="chat-header-button"
      />
    ) : null;

  const heading = (
    <h1
      className={`chat-header-title${chat && chat.title === null ? ' text-3' : ''}`}
      data-testid="chat-title"
    >
      {chat !== null && !archived ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              ref={titleRef}
              className="chat-header-rename"
              onClick={() => setRenaming(true)}
            >
              {title}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="chat-header-title-tip">
            {t(`${title}（点一下改名）`, `${title} (press to rename)`)}
          </TooltipContent>
        </Tooltip>
      ) : (
        <span title={title}>{title}</span>
      )}
    </h1>
  );

  const state = (
    <div className="chat-header-status" data-testid="chat-header-status">
      <TurnStatusBadge status={turnStatus} />
      {adminAgent ? (
        <span className="chip chip-s chip-warn" data-testid="chat-header-admin-agent">
          {t('管理员智能体', 'Admin agent')}
        </span>
      ) : null}
      {archived ? (
        <span className="chip chip-s chip-neutral" data-testid="chat-archived-chip">
          {t('已归档', 'Archived')}
        </span>
      ) : null}
    </div>
  );

  const side = (
    <>
      {fileCount > 0 && !phone ? (
        <Button
          variant="ghost"
          size="s"
          icon="paperclip"
          onClick={onOpenFiles}
          className="chat-header-files"
          data-testid="chat-files-open"
        >
          {filesLabel}
        </Button>
      ) : null}
      {chat ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="s"
              icon="more"
              iconOnly
              aria-label={t('更多操作', 'More actions')}
              className="chat-header-button chat-header-more"
              data-testid="chat-header-menu"
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {fileCount > 0 && phone ? (
              <DropdownMenuItem onSelect={onOpenFiles}>{filesLabel}</DropdownMenuItem>
            ) : null}
            {adminAgent && canOpen(hrefs.platformAdminAgent()) !== false ? (
              // The targets are one choice for every admin agent chat of the reader in this
              // trial workspace; they are chosen on 平台 · 管理员智能体, which says so — on this
              // trial workspace's card, its 选择目标工作区 open (S11 AA4e, UX P3-2 on #945).
              <DropdownMenuItem
                data-testid="chat-header-admin-targets"
                onSelect={() =>
                  navigate(
                    workspaceId === null
                      ? hrefs.platformAdminAgent()
                      : hrefs.platformAdminAgent(workspaceId, { targets: true }),
                  )
                }
              >
                {t('目标工作区…', 'Target workspaces…')}
              </DropdownMenuItem>
            ) : null}
            {!archived ? (
              <DropdownMenuItem data-testid="chat-header-rename" onSelect={() => setRenaming(true)}>
                {t('改名', 'Rename')}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem data-testid="chat-header-copy-id" onSelect={() => void copyId()}>
              {t('复制对话编号', 'Copy the chat id')}
            </DropdownMenuItem>
            {archived ? (
              <DropdownMenuItem
                data-testid="chat-header-restore"
                disabled={restoringId === chat.id}
                onSelect={() => void restore(chat)}
              >
                {t('恢复', 'Restore')}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                data-testid="chat-header-archive"
                onSelect={() => setArchiveTarget(chat)}
              >
                {t('归档', 'Archive')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );

  const renameForm =
    renaming && chat ? (
      <ChatRenameForm
        client={client}
        chat={chat}
        onSaved={(updated) => {
          onChatChanged(updated);
          endRename();
        }}
        onCancel={endRename}
      />
    ) : null;

  return (
    <TooltipProvider>
      {slots !== null ? (
        <>
          {createPortal(
            <>
              {back}
              <div className="mobile-topbar-text">
                {heading}
                {state}
              </div>
            </>,
            slots.title,
          )}
          {createPortal(side, slots.end)}
          {renameForm !== null ? <div className="chat-header">{renameForm}</div> : null}
        </>
      ) : (
        <header className="chat-header">
          {onExpandList !== undefined ? (
            <Button
              variant="ghost"
              size="s"
              icon="sidebar"
              iconOnly
              aria-label={t('展开对话列表', 'Expand chat list')}
              aria-expanded={false}
              aria-controls={CHAT_LIST_PANE_ID}
              onClick={onExpandList}
              className="chat-header-button"
              data-testid="chat-list-expand"
            />
          ) : null}
          {back}
          <div className="chat-header-main">
            {renameForm ?? (
              <>
                {heading}
                {state}
              </>
            )}
          </div>
          <div className="chat-header-side">{side}</div>
        </header>
      )}
      <ChatArchiveConfirm
        client={client}
        chat={archiveTarget}
        onChanged={onChatChanged}
        onClose={() => setArchiveTarget(null)}
      />
    </TooltipProvider>
  );
}
