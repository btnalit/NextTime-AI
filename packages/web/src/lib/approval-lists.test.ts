import { ACTION_REQUEST_STATUS_VALUES } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { HISTORY_DECISIONS, sortPending } from './approval-lists.js';

describe('lib/approval-lists', () => {
  it('puts every status under exactly one decision, so no request is missing from every filter', () => {
    expect(Object.values(HISTORY_DECISIONS).flat().sort()).toEqual(
      [...ACTION_REQUEST_STATUS_VALUES].sort(),
    );
  });

  it('sorts by how long each waits, within the impact when asked, and leaves its input alone', () => {
    const rows = [
      { id: 'a', blastRadius: 'low', requestedAt: '2026-09-03T00:01:00.000Z' },
      { id: 'b', blastRadius: 'high', requestedAt: '2026-09-03T00:03:00.000Z' },
      { id: 'c', blastRadius: 'high', requestedAt: '2026-09-03T00:02:00.000Z' },
      { id: 'd', blastRadius: 'medium', requestedAt: '2026-09-03T00:00:00.000Z' },
    ] as const;
    const ids = (sorted: readonly { readonly id: string }[]) =>
      sorted.map((row) => row.id).join('');
    expect(ids(sortPending(rows, 'waited'))).toBe('dacb');
    expect(ids(sortPending(rows, 'impact'))).toBe('cbda');
    expect(ids(rows)).toBe('abcd');
  });
});
