import type { CapabilityCaller } from '../lib/clients.js';
import { useT } from '../lib/i18n.js';
import { ChatListPane } from './chat/ChatListPane.js';
import { EmptyState } from './kit/empty-state.js';

export type { ChatSummary } from '../lib/chat-lifecycle.js';

export interface ChatListPageProps {
  /** The WS client — `list_chats` / `new_chat` / `archive_chat` / `unarchive_chat` /
   *  `rename_chat` are `chat`-group capabilities (WS-eligible). */
  readonly client: CapabilityCaller;
  readonly onSelectChat: (chatId: string) => void;
  /** S11 AA4c-3: a platform administrator in a trial workspace (`chat/ChatListPane`). */
  readonly adminAgent?: boolean;
}

/**
 * components/ChatListPage (console redesign P3-2, V3 "对话"): the chat-list route. The three-pane
 * layout (`Chat.dc.html`) is shared with `ChatPage` through `chat/ChatListPane` — this page renders
 * that pane plus a conversation area that has nothing open yet, instead of the pre-redesign
 * standalone list page (breadcrumb/page-header + a full-width row list, S6-A). What the agent can
 * use is on 今天 (batch 14a).
 */
export function ChatListPage({ client, onSelectChat, adminAgent }: ChatListPageProps) {
  const t = useT();
  return (
    <div className="chat-page" data-testid="chats-page">
      <div className="chat-workspace" data-active-pane="list">
        <ChatListPane client={client} onSelectChat={onSelectChat} adminAgent={adminAgent} />
        <div className="chat-conversation-pane chat-conversation-pane-empty">
          <EmptyState
            title={t('选一个对话，或开始新对话', 'Pick a chat, or start a new one')}
            body={t(
              '入口 agent 可以观察系统、提出动作并代表你派发 Worker。',
              'The entry agent can observe systems, propose actions and spawn Workers on your behalf.',
            )}
            testId="chat-conversation-empty"
          />
        </div>
      </div>
    </div>
  );
}
