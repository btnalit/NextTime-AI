import { HANDOFF_JUDGMENT_REASON_VALUES, TASK_NOT_CONTINUED_REASON_VALUES } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import {
  chainHeads,
  handoffText,
  mayHaveChain,
  notContinuedText,
  segmentNumber,
} from './task-chain.js';
import type { TaskSummary } from './tasks.js';

const zh: Translate = (zhText) => zhText;
const en: Translate = (_zh, enText) => enText;

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: 'task-1',
    status: 'completed',
    onBehalfOf: 'p-1',
    workerDefinitionId: 'wd-1',
    workerDefinitionVersion: 1,
    input: { need: 'tidy the logs' },
    result: null,
    tokenBudget: 1000,
    tokensUsed: 0,
    tokensCounted: 0,
    cacheReadPermille: 100,
    durationLimitSec: null,
    failureReason: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    completedAt: null,
    failedAt: null,
    cancelledAt: null,
    workerRuns: [],
    ...overrides,
  };
}

/** lib/task-chain (legacy 967 stage 3, W3-4). */
describe('task-chain', () => {
  it('the list folds every segment another one continues into the last, by its own continuedBy or by a row that continues it', () => {
    const first = task({ id: 'a', continuedBy: 'b' });
    const second = task({ id: 'b', continuedFrom: 'a', continuedBy: 'c' });
    const third = task({ id: 'c', continuedFrom: 'b', status: 'running' });
    const alone = task({ id: 'z' });
    expect(chainHeads([third, alone, second, first]).map((row) => row.id)).toEqual(['c', 'z']);
    // A push brought the next segment before the earlier one was read again: the earlier one does
    // not yet say it is continued, the next one says what it continues.
    const stale = task({ id: 'a' });
    const fresh = task({ id: 'b', continuedFrom: 'a', status: 'running' });
    expect(chainHeads([fresh, stale]).map((row) => row.id)).toEqual(['b']);
    // Filtered rows are folded against every row at hand, not only the filtered ones.
    expect(chainHeads([stale], [fresh, stale])).toEqual([]);
  });

  it('numbers a segment by counting back through the Tasks at hand', () => {
    const rows = [
      task({ id: 'a', continuedBy: 'b' }),
      task({ id: 'b', continuedFrom: 'a', continuedBy: 'c' }),
      task({ id: 'c', continuedFrom: 'b' }),
    ];
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(rows.map((row) => segmentNumber(row, byId))).toEqual([1, 2, 3]);
    // The earlier segment is not at hand: it still counts, once.
    expect(segmentNumber(task({ id: 'c', continuedFrom: 'gone' }), new Map())).toBe(2);
    // A loop (no such chain can be stored, task/0021) ends rather than spins.
    const loop = [task({ id: 'x', continuedFrom: 'y' }), task({ id: 'y', continuedFrom: 'x' })];
    expect(segmentNumber(loop[0] as TaskSummary, new Map(loop.map((row) => [row.id, row])))).toBe(
      3,
    );
  });

  it('reads the chain only for a Task that continues one, is continued, or handed back work left', () => {
    expect(mayHaveChain(task())).toBe(false);
    expect(mayHaveChain(task({ result: { summary: 'done' } }))).toBe(false);
    expect(mayHaveChain(task({ result: { unfinished: [] } }))).toBe(false);
    expect(mayHaveChain(task({ result: { unfinished: ['rotate the rest'] } }))).toBe(true);
    expect(mayHaveChain(task({ continuedFrom: 'a' }))).toBe(true);
    expect(mayHaveChain(task({ continuedBy: 'b' }))).toBe(true);
    // Already read: no second call.
    expect(
      mayHaveChain(
        task({
          continuedFrom: 'a',
          chain: {
            segments: [
              {
                taskId: 'task-1',
                status: 'completed',
                tokenBudget: 1000,
                tokensUsed: 0,
                tokensCounted: 0,
                createdAt: '2026-12-01T00:00:00.000Z',
              },
            ],
          },
        }),
      ),
    ).toBe(false);
  });

  it('says every handoff judgment and every reason not to carry on in both languages, each its own line', () => {
    const judged = HANDOFF_JUDGMENT_REASON_VALUES.map((reason) =>
      handoffText({ state: 'judged', nearLine: reason !== 'not_near', reason }, zh),
    );
    expect(new Set(judged).size).toBe(HANDOFF_JUDGMENT_REASON_VALUES.length);
    for (const [index, reason] of HANDOFF_JUDGMENT_REASON_VALUES.entries()) {
      expect(judged[index]).not.toBe(reason);
      expect(handoffText({ state: 'judged', nearLine: true, reason }, en)).not.toBe(reason);
    }
    expect(handoffText({ state: 'pending' }, zh)).toBe('交接待判定');
    const notContinued = TASK_NOT_CONTINUED_REASON_VALUES.map((reason) =>
      notContinuedText(reason, zh),
    );
    expect(new Set(notContinued).size).toBe(TASK_NOT_CONTINUED_REASON_VALUES.length);
    for (const [index, reason] of TASK_NOT_CONTINUED_REASON_VALUES.entries()) {
      expect(notContinued[index]).not.toBe(reason);
      expect(notContinuedText(reason, en)).not.toBe(reason);
    }
    expect(notContinuedText('no_progress', zh)).toBe(
      '和之前几段相比没有新的门调用，也没有新观察到的事实',
    );
  });
});
