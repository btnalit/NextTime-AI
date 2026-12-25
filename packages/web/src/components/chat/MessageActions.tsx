import { type ReactNode, useRef } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { auditHrefForNode } from '../../lib/graph-route.js';
import { useT } from '../../lib/i18n.js';
import {
  type RenderedCopy,
  asQuote,
  renderedCopy,
  seenText,
  selectionWithin,
} from '../../lib/message-copy.js';
import type { ChatMessage } from '../../lib/ws-client.js';
import { Button } from '../kit/button.js';
import { CopyAction, CopyTextButton, useCopy } from '../kit/copy-text-button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../kit/dropdown-menu.js';
import { Icon } from '../kit/icon.js';

export interface ReplyActionsProps {
  /** Everything the Turn's reply is stored as, in order: the runtime stores one per stretch of
   *  text, and a reader sees one reply. */
  readonly parts: readonly ChatMessage[];
  readonly turnId: string | null;
  /** The Turn was stopped: what it had written can be copied, and the message asked again. */
  readonly stopped: boolean;
  /** Puts a text into the message box; absent when nothing can be sent here. */
  readonly onWrite?: (text: string) => void;
  /** Sends the Turn's message again; absent unless this is the last Turn and none is open. */
  readonly onAskAgain?: () => void;
  /** At the end of the row: the requester's judgement. */
  readonly children?: ReactNode;
}

/**
 * components/chat/MessageActions: what can be done with a message, one row of quiet buttons under
 * it (batch 13b, docs/console/chat-design-2026-12-24.md §10.4). A reply: copy it, quote it (or the
 * part that is selected), ask again, and in 「⋯」 what is seldom needed. The newest reply's row is
 * always there; an earlier one's shows when the pointer or the keyboard is on the message, and
 * always where nothing hovers (`.message-acts`, styles/pages.css).
 */
export function ReplyActions({
  parts,
  turnId,
  stopped,
  onWrite,
  onAskAgain,
  children,
}: ReplyActionsProps) {
  const t = useT();
  const canOpen = useCanOpen();
  const { outcome, copy } = useCopy();
  const row = useRef<HTMLDivElement>(null);
  const source = seenText(parts.map((part) => part.text).join('\n\n'));

  /** Each part as it stands in the thread. */
  function shown(): Element[] {
    const thread = row.current?.closest('.chat-thread');
    return parts.flatMap(
      (part) => thread?.querySelector(`[data-sequence="${part.sequence}"] .markdown-body`) ?? [],
    );
  }

  function read(): string | RenderedCopy {
    const bodies = shown();
    // The renderer has not arrived, or failed: the thread shows the text as it is stored.
    return bodies.length === parts.length ? renderedCopy(bodies) : source;
  }

  return (
    <div className="message-acts" ref={row} data-testid="reply-actions">
      <CopyAction
        name={t('复制这条回复', 'Copy this reply')}
        outcome={outcome}
        onCopy={() => void copy(read())}
      />
      {onWrite && !stopped ? (
        <button
          type="button"
          className="text-action"
          aria-label={t('引用这条回复，或选中的一段', 'Quote this reply, or the selected part')}
          // The selection is what is quoted: pressing the button must not clear it.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onWrite(asQuote(seenText(selectionWithin(shown()) ?? source)))}
        >
          <Icon name="quote" size="s" />
          {t('引用', 'Quote')}
        </button>
      ) : null}
      {onAskAgain ? (
        <button
          type="button"
          className="text-action"
          aria-label={t('再问一次：把上一条消息再发一次', 'Ask again: send the last message again')}
          onClick={onAskAgain}
        >
          <Icon name="refresh" size="s" />
          {t('再问一次', 'Ask again')}
        </button>
      ) : null}
      {stopped ? null : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="text-action"
              aria-label={t('更多操作', 'More actions')}
              data-testid="reply-more"
            >
              <Icon name="more" size="s" className="message-more" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => void copy(source)}>
              <Icon name="copy" size="s" />
              {t('复制为 Markdown', 'Copy as Markdown')}
            </DropdownMenuItem>
            {turnId !== null && canOpen(auditHrefForNode(turnId)) !== false ? (
              <DropdownMenuItem asChild>
                <a href={auditHrefForNode(turnId)}>
                  <Icon name="document" size="s" />
                  {t('看这一轮的记录', "See this turn's record")}
                </a>
              </DropdownMenuItem>
            ) : null}
            {turnId !== null ? (
              <DropdownMenuItem onSelect={() => void copy(turnId)}>
                <Icon name="copy" size="s" />
                {t('复制这一轮的编号', "Copy this turn's id")}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {children}
    </div>
  );
}

/** Under a message a person sent: copy it, or put it back into the message box to send it changed.
 *  What was sent stays as it is. */
export function UserMessageActions({
  text,
  onWrite,
}: {
  readonly text: string;
  readonly onWrite?: (text: string) => void;
}) {
  const t = useT();
  return (
    <span className="message-acts" data-testid="user-message-actions">
      <CopyTextButton name={t('复制这条消息', 'Copy this message')} read={() => text} />
      {onWrite ? (
        <button type="button" className="text-action" onClick={() => onWrite(text)}>
          <Icon name="edit" size="s" />
          {t('改一改再发', 'Edit and send')}
        </button>
      ) : null}
    </span>
  );
}

/** Where a Turn left no reply — it failed, or was stopped before it wrote — asking again is the
 *  thing to do. */
export function AskAgainButton({ onAskAgain }: { readonly onAskAgain: () => void }) {
  const t = useT();
  return (
    <Button
      variant="secondary"
      size="s"
      className="ask-again self-start"
      onClick={onAskAgain}
      data-testid="ask-again"
    >
      <Icon name="refresh" size="s" />
      {t('再问一次', 'Ask again')}
    </Button>
  );
}
