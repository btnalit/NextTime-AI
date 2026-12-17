import { HANDOFF_JUDGMENT_REASON_VALUES, TASK_NOT_CONTINUED_REASON_VALUES } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import {
  chainHeads,
  handoffText,
  mayHaveChain,
  notContinuedText,
  segmentNumber,
  singleSegmentText,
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
      notContinuedText({ reason }, zh),
    );
    expect(new Set(notContinued).size).toBe(TASK_NOT_CONTINUED_REASON_VALUES.length);
    for (const [index, reason] of TASK_NOT_CONTINUED_REASON_VALUES.entries()) {
      expect(notContinued[index]).not.toBe(reason);
      expect(notContinuedText({ reason }, en)).not.toBe(reason);
    }
    expect(notContinuedText({ reason: 'no_progress' }, zh)).toBe(
      '和之前几段相比没有新的门调用，也没有新观察到的事实',
    );
  });

  it('says a limit of 0 as continuations turned off, as the audit page does, and any other limit with its number (UX on W3-4)', () => {
    expect(notContinuedText({ reason: 'continuations', maxContinuations: 0 }, zh)).toBe(
      '这个工作区关掉了续作（「模型与配额」里的续作次数上限是 0）',
    );
    expect(notContinuedText({ reason: 'continuations', maxContinuations: 0 }, en)).toBe(
      'this workspace turned continuations off (Max continuations is 0 under Models & Quotas)',
    );
    expect(notContinuedText({ reason: 'continuations', maxContinuations: 2 }, zh)).toBe(
      '续作次数已到上限（2 次）',
    );
    expect(notContinuedText({ reason: 'continuations', maxContinuations: 2 }, en)).toBe(
      'its continuations ran out (limit 2)',
    );
    expect(notContinuedText({ reason: 'continuations' }, zh)).toBe('续作次数已到上限');
  });

  it('says a Task that handed back work left and was not carried on as what happened to it, without segments (UX on W3-4)', () => {
    const segment = {
      taskId: 'a',
      status: 'completed' as const,
      tokenBudget: 50000,
      tokensUsed: 9000,
      tokensCounted: 9000,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    expect(singleSegmentText(segment, zh)).toBeUndefined();
    expect(singleSegmentText({ ...segment, handoff: { state: 'pending' } }, zh)).toBe(
      '这个任务交回了没做完的事，平台还在判定要不要接着做。',
    );
    const far = {
      ...segment,
      handoff: { state: 'judged', nearLine: false, reason: 'not_near' },
    } as const;
    expect(singleSegmentText(far, zh)).toBe(
      '这个任务交回了没做完的事，但离预算线还远，按收尾交付，平台不接着做。',
    );
    expect(singleSegmentText(far, en)).toBe(
      'This task handed back work left but was far from its budget’s line, so it is delivered as a wrap-up and the platform does not carry it on.',
    );
    expect(
      singleSegmentText(
        { ...segment, handoff: { state: 'judged', nearLine: false, reason: 'no_budget' } },
        zh,
      ),
    ).toBe('这个任务交回了没做完的事，但它没有 Token 预算，按收尾交付，平台不接着做。');
    const near = {
      ...segment,
      handoff: { state: 'judged', nearLine: true, reason: 'budget_share' },
    } as const;
    expect(singleSegmentText(near, zh)).toBe(
      '这个任务快用完 Token 预算时交回了没做完的事，平台还没决定是否接着做。',
    );
    expect(
      singleSegmentText(
        { ...near, next: { kind: 'not_continued', reason: 'continuations', maxContinuations: 0 } },
        zh,
      ),
    ).toBe(
      '这个任务快用完 Token 预算时交回了没做完的事，平台没有接着做：这个工作区关掉了续作（「模型与配额」里的续作次数上限是 0）。',
    );
    expect(
      singleSegmentText({ ...near, next: { kind: 'not_continued', reason: 'quota' } }, en),
    ).toBe(
      'This task handed back work left as it neared its token budget, and the platform did not carry it on: a quota refused it (such as the daily cost budget).',
    );
  });
});
