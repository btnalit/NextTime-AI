import type { ChatWire } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { chatDayLabel, chatListInstant, chatListTime, groupChatsByDay } from './chat-list.js';
import type { Translate } from './i18n.js';

const zh: Translate = (text) => text;

function chat(id: string, at: Date, overrides: Partial<ChatWire> = {}): ChatWire {
  return {
    id,
    ownerPrincipalId: 'p-1',
    title: id,
    visibility: 'private',
    createdAt: at.toISOString(),
    archivedAt: null,
    lastActivityAt: at.toISOString(),
    hasRunningTurn: false,
    hasQueuedTurn: false,
    agentKind: 'entry',
    ...overrides,
  };
}

/** Local time: the groups are the reader's days, not UTC's. */
const NOW = new Date(2026, 11, 25, 10, 0);

describe('groupChatsByDay', () => {
  it('puts each chat under the day it was last active, newest first, and leaves empty days out', () => {
    const groups = groupChatsByDay(
      [
        chat('last-minute-yesterday', new Date(2026, 11, 24, 23, 59)),
        chat('last-week', new Date(2026, 11, 18, 9, 0)),
        chat('midnight', new Date(2026, 11, 25, 0, 0)),
        chat('just-now', new Date(2026, 11, 25, 9, 58)),
      ],
      NOW.getTime(),
    );
    expect(groups.map((group) => [group.day, group.chats.map((c) => c.id)])).toEqual([
      ['today', ['just-now', 'midnight']],
      ['yesterday', ['last-minute-yesterday']],
      ['earlier', ['last-week']],
    ]);
    expect(groupChatsByDay([chat('a', new Date(2026, 0, 1))], NOW.getTime())).toHaveLength(1);
  });

  it('takes a chat the kernel dates a little ahead of this clock as today', () => {
    const nearMidnight = new Date(2026, 11, 25, 23, 59, 58);
    const [group] = groupChatsByDay(
      [chat('ahead', new Date(2026, 11, 26, 0, 0, 1))],
      nearMidnight.getTime(),
    );
    expect(group?.day).toBe('today');
  });

  it('puts an archived chat under the day it was archived', () => {
    const archivedAt = new Date(2026, 11, 25, 8, 0).toISOString();
    const archived = chat('old', new Date(2026, 10, 1), { archivedAt });
    expect(chatListInstant(archived)).toBe(archivedAt);
    expect(groupChatsByDay([archived], NOW.getTime())[0]?.day).toBe('today');
  });
});

describe('what a row says', () => {
  it('is the clock where the group names the day, else the date', () => {
    const at = new Date(2026, 11, 18, 9, 5).toISOString();
    expect(chatListTime(at, 'today', zh)).toBe('09:05');
    expect(chatListTime(at, 'yesterday', zh)).toBe('09:05');
    expect(chatListTime(at, 'earlier', zh)).toContain('18');
    expect(chatListTime(at, 'earlier', zh)).not.toContain('09:05');
    expect(['today', 'yesterday', 'earlier'].map((d) => chatDayLabel(d as 'today', zh))).toEqual([
      '今天',
      '昨天',
      '更早',
    ]);
  });
});
