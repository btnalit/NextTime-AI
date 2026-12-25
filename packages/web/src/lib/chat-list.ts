import { type ChatSummary, isArchived } from './chat-lifecycle.js';
import { formatDay, formatTime, isSameDay } from './format.js';
import type { Translate } from './i18n.js';

/**
 * lib/chat-list: the chat list by day (batch 13c, docs/console/chat-design-2026-12-24.md §10.4):
 * 今天, 昨天, 更早, each newest first, by when a chat was last active — an archived one, by when it
 * was archived.
 */
export type ChatDay = 'today' | 'yesterday' | 'earlier';

export interface ChatDayGroup {
  readonly day: ChatDay;
  readonly chats: readonly ChatSummary[];
}

/** The time a chat stands under. */
export function chatListInstant(chat: ChatSummary): string {
  return isArchived(chat) && chat.archivedAt !== null ? chat.archivedAt : chat.lastActivityAt;
}

function dayOf(iso: string, now: number): ChatDay {
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  // The kernel's clock may be a little ahead of this one's: later than now is today.
  if (Date.parse(iso) > now || isSameDay(iso, today.toISOString())) return 'today';
  return isSameDay(iso, yesterday.toISOString()) ? 'yesterday' : 'earlier';
}

export function groupChatsByDay(
  chats: readonly ChatSummary[],
  now: number = Date.now(),
): readonly ChatDayGroup[] {
  const newestFirst = [...chats].sort(
    (a, b) => Date.parse(chatListInstant(b)) - Date.parse(chatListInstant(a)),
  );
  return (['today', 'yesterday', 'earlier'] as const)
    .map((day) => ({
      day,
      chats: newestFirst.filter((chat) => dayOf(chatListInstant(chat), now) === day),
    }))
    .filter((group) => group.chats.length > 0);
}

export function chatDayLabel(day: ChatDay, t: Translate): string {
  switch (day) {
    case 'today':
      return t('今天', 'Today');
    case 'yesterday':
      return t('昨天', 'Yesterday');
    case 'earlier':
      return t('更早', 'Earlier');
  }
}

/** The clock where the group already says the day, else the date. */
export function chatListTime(iso: string, day: ChatDay, t: Translate): string {
  return day === 'earlier' ? formatDay(iso, t) : formatTime(iso);
}
