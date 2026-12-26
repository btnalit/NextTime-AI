import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import type { AttachmentTransport } from '../../lib/attachments.js';
import type { ChatSummary } from '../../lib/chat-lifecycle.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import type { TurnStatus } from '../../lib/streaming-reducer.js';
import { Button } from '../kit/button.js';
import { Icon } from '../kit/icon.js';
import { Textarea } from '../kit/textarea.js';
import { useShellActions } from '../shell/shell-actions.js';
import { AdminAgentTargetsHint } from './AdminAgentTargetsHint.js';
import { CannotActHint } from './CannotActHint.js';
import { AttachFileButton, DraftFiles } from './ComposerAttachments.js';
import { ChatModelHealthNotice, ModelSwitcher, type RunningModelHealth } from './ModelSwitcher.js';
import type { AttachmentDraft } from './useAttachmentDraft.js';
import type { ChatAttachments } from './useChatAttachments.js';
import type { ComposerState } from './useComposer.js';

/** Where the box is one row (`styles/pages.css`): its text starts one line high. */
const PHONE_QUERY = '(max-width: 640px)';

export interface ComposerProps {
  readonly http: CapabilityCaller;
  readonly composer: ComposerState;
  readonly turnStatus: TurnStatus;
  readonly onStop: () => void;
  readonly agentKind: 'entry' | 'admin_agent';
  /** The chat, once it is archived: it can only be read, and restored from here. */
  readonly archivedChat: ChatSummary | null;
  readonly restoring: boolean;
  readonly onRestore: (chat: ChatSummary) => void;
  /** C-005: absent, the box offers no files. */
  readonly attachments?: AttachmentTransport;
  readonly chatFiles: ChatAttachments;
  readonly fileDraft: AttachmentDraft;
  /** What the last send came back with (`ChatPage`), over the box. */
  readonly children?: ReactNode;
}

/**
 * components/chat/Composer (batch 13c, docs/console/chat-design-2026-12-24.md §10.4): the message
 * box — the files a message carries, its text, and one row under them with 附加文件, the model and
 * 发送. 停止 stands where 发送 was while a Turn runs; text can still be typed then, and sent once it
 * is over. What the box holds and how it is sent is `useComposer`'s.
 */
export function Composer({
  http,
  composer,
  turnStatus,
  onStop,
  agentKind,
  archivedChat,
  restoring,
  onRestore,
  attachments,
  chatFiles,
  fileDraft,
  children,
}: ComposerProps) {
  const t = useT();
  const { canSwitchWorkspace, openPalette } = useShellActions();
  const phone = useMediaQuery(PHONE_QUERY);
  // #530 必修 3: the model the next Turn runs, when its provider is not known to work.
  const [runningModel, setRunningModel] = useState<RunningModelHealth | null>(null);
  const running = turnStatus === 'running';
  const waiting = turnStatus === 'queued';
  const adminAgent = agentKind === 'admin_agent';
  // A person puts files only into their own entry chats (the kernel's upload route).
  const canAttach = attachments !== undefined && !adminAgent;

  // 停止 goes away with the Turn it stopped, and the focus on it: to the box, where the person goes
  // on. Not on a touch screen, where that would open the keyboard over the reply.
  const stopPressed = useRef(false);
  const { textareaRef } = composer;
  useEffect(() => {
    if (running || !stopPressed.current) return;
    stopPressed.current = false;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    if (window.matchMedia?.('(hover: none)').matches) return;
    textareaRef.current?.focus({ preventScroll: true });
  }, [running, textareaRef]);

  // 恢复 goes away with the restore it asked for: focus goes to the box that takes its place, on the
  // same terms.
  const restorePressed = useRef(false);
  const isArchived = archivedChat !== null;
  useEffect(() => {
    if (!restorePressed.current || restoring) return;
    restorePressed.current = false;
    if (isArchived || window.matchMedia?.('(hover: none)').matches) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    textareaRef.current?.focus({ preventScroll: true });
  }, [isArchived, restoring, textareaRef]);

  if (archivedChat !== null) {
    return (
      <div className="composer-wrap">
        <div className="composer">
          {children}
          <div className="composer-archived" data-testid="chat-archived-notice">
            <Icon name="box" size="s" />
            <span>{t('这个对话已归档，只能看。', 'This chat is archived and read-only.')}</span>
            {/* ux-lint-allow-disabled: the restore it asked for is on its way. Only said to be
                disabled, since `disabled` itself would drop the focus on it. */}
            <Button
              size="s"
              onClick={() => {
                if (restoring) return;
                restorePressed.current = true;
                onRestore(archivedChat);
              }}
              aria-disabled={restoring || undefined}
              aria-busy={restoring || undefined}
              data-testid="chat-composer-restore"
            >
              {t('恢复', 'Restore')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="composer-wrap">
      <form className="composer" onSubmit={composer.handleSubmit}>
        <ChatModelHealthNotice running={runningModel} />
        {/* S11 AA4e (UX P3-3 on #947): inside the composer, so it lines up with the input. */}
        {adminAgent ? <AdminAgentTargetsHint http={http} /> : null}
        {children}
        {adminAgent ? null : <CannotActHint http={http} />}
        <div
          className="composer-box"
          onDragOver={(event) => {
            if (canAttach && event.dataTransfer.types.includes('Files')) event.preventDefault();
          }}
          onDrop={(event) => {
            if (!canAttach || event.dataTransfer.files.length === 0) return;
            event.preventDefault();
            fileDraft.add(Array.from(event.dataTransfer.files));
          }}
        >
          <DraftFiles
            draft={fileDraft}
            textEmpty={composer.composerText.trim() === ''}
            transport={attachments}
          />
          <Textarea
            ref={textareaRef}
            value={composer.composerText}
            onChange={(event) => composer.setComposerText(event.target.value)}
            onKeyDown={composer.handleComposerKeyDown}
            placeholder={t('输入消息…', 'Message…')}
            minRows={phone ? 1 : 2}
            readOnly={composer.sending}
            aria-label="Message"
          />
          <div className="composer-controls">
            {canAttach ? (
              <AttachFileButton
                limits={chatFiles.limits}
                limitsFailed={chatFiles.loadError !== null && chatFiles.limits === null}
                disabled={composer.sending}
                onPick={fileDraft.add}
              />
            ) : null}
            <ModelSwitcher
              http={http}
              turnRunning={running}
              onRunningModel={setRunningModel}
              // C-005 AT3: whether an image can be uploaded follows the model the next Turn runs
              // (`model_no_vision`): a switch saved here reads the limits again.
              {...(attachments !== undefined ? { onModelChosen: chatFiles.reloadLimits } : {})}
            />
            <span className="composer-keys">
              {running || waiting
                ? t('答完后才能发送', 'You can send once it has answered')
                : t(
                    'Enter 发送 · Shift + Enter 换行',
                    'Enter to send · Shift + Enter for a new line',
                  )}
            </span>
            {running ? (
              // ux-lint-allow-disabled: the stop is on its way. Only said to be disabled, since
              // `disabled` itself would drop the focus on it.
              <Button
                key="stop"
                className="composer-stop"
                aria-label={t('停止这一轮', 'Stop this turn')}
                aria-disabled={composer.busy || undefined}
                onClick={() => {
                  if (composer.busy) return;
                  stopPressed.current = true;
                  onStop();
                }}
              >
                <span className="composer-stop-square" aria-hidden="true" />
                {t('停止', 'Stop')}
              </Button>
            ) : (
              // ux-lint-allow-disabled: the box is empty, the line beside it says the Turn has to
              // end first, or the line above it says a file is still being checked.
              <Button
                key="send"
                type="submit"
                variant="primary"
                className="composer-send p-0"
                aria-label={t('发送', 'Send')}
                title={
                  fileDraft.waiting
                    ? t('等文件检查完再发送', 'Wait until the files are checked')
                    : undefined
                }
                disabled={
                  waiting ||
                  composer.busy ||
                  composer.composerText.trim().length === 0 ||
                  fileDraft.waiting
                }
                aria-busy={composer.sending || undefined}
              >
                <Icon name="arrow-up" />
              </Button>
            )}
          </div>
        </div>
        <p className={`composer-note${adminAgent ? ' composer-note-elsewhere' : ''}`}>
          {adminAgent ? (
            // Legacy 1184: said for as long as the chat goes on, not only while it is empty.
            <>
              {t(
                '目标、定时任务和日常的事，请到工作区的对话里说',
                'Goals, scheduled tasks and everyday work belong in a chat of their workspace',
              )}
              {canSwitchWorkspace ? (
                <button
                  type="button"
                  className="composer-note-action"
                  onClick={() => openPalette('workspaces')}
                >
                  {t('切换工作区', 'Switch workspace')}
                </button>
              ) : null}
            </>
          ) : (
            t(
              '智能体要执行的动作都走审批，要人批准的会等你',
              'Anything the agent would execute goes through approval; what needs a person waits for you',
            )
          )}
        </p>
      </form>
    </div>
  );
}
