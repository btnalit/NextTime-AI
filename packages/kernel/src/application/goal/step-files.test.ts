import { describe, expect, it } from 'vitest';
import type { TaskDirsKeepInput } from '../../adapters/supervisor-client/index.js';
import { type StepFilesAnswers, askStepFiles, judgeStepFiles } from './step-files.js';

/**
 * Unit tests for legacy 1074 (site 3, docs/kernel-transactions.md §3): what the advance makes of
 * the worker-supervisor's answers about a step's upstream directories, asked after it commits
 * (`judgeStepFiles`, `askStepFiles`). The advance with the database is in
 * `gateway/goal-step-files.integration.test.ts`.
 */

const PORT = { keepTaskDirs: async () => [] };
const A = { stepKey: 'a', taskId: 'task-a', attempt: 1 };
const C = { stepKey: 'c', taskId: 'task-c', attempt: 2 };

describe('judgeStepFiles', () => {
  it('asks about the Tasks it has no answer for, and only those', () => {
    expect(judgeStepFiles(PORT, 'b', [A, C], new Map())).toEqual({
      kind: 'ask',
      taskIds: ['task-a', 'task-c'],
    });
    expect(judgeStepFiles(PORT, 'b', [A, C], new Map([['task-a', 'kept']]))).toEqual({
      kind: 'ask',
      taskIds: ['task-c'],
    });
  });

  it('a source that changed since the answers is asked about anew: answers are by Task', () => {
    // c's step was retried meanwhile: its accepted attempt is another Task.
    const answers: StepFilesAnswers = new Map([
      ['task-a', 'kept'],
      ['task-c-before', 'kept'],
    ]);
    expect(judgeStepFiles(PORT, 'b', [A, C], answers)).toEqual({
      kind: 'ask',
      taskIds: ['task-c'],
    });
  });

  it('ready, wait and blocked from the answers, as when it asked itself', () => {
    expect(
      judgeStepFiles(
        PORT,
        'b',
        [A, C],
        new Map([
          ['task-a', 'kept'],
          ['task-c', 'kept'],
        ]),
      ),
    ).toEqual({
      kind: 'ready',
      upstream: [
        { stepKey: 'a', taskId: 'task-a' },
        { stepKey: 'c', taskId: 'task-c' },
      ],
    });
    expect(
      judgeStepFiles(
        PORT,
        'b',
        [A, C],
        new Map([
          ['task-a', 'running'],
          ['task-c', 'kept'],
        ]),
      ),
    ).toEqual({ kind: 'wait' });
    expect(
      judgeStepFiles(
        PORT,
        'b',
        [A, C],
        new Map([
          ['task-a', 'running'],
          ['task-c', 'missing'],
        ]),
      ),
    ).toMatchObject({ kind: 'blocked', state: 'missing' });
  });

  it('throws when the supervisor cannot be asked, or left a Task out of its answer', () => {
    expect(() => judgeStepFiles(undefined, 'b', [A], new Map())).toThrow(
      'step b reads the files of earlier steps, and the worker-supervisor cannot be asked',
    );
    expect(() => judgeStepFiles({}, 'b', [A], new Map())).toThrow('cannot be asked');
    expect(() => judgeStepFiles(PORT, 'b', [A], new Map([['task-a', null]]))).toThrow(
      'the worker-supervisor did not answer for the files of step a (task task-a)',
    );
  });
});

describe('askStepFiles', () => {
  it('asks once for all of them, in the run, and maps a Task left out to null', async () => {
    const asked: (readonly TaskDirsKeepInput[])[] = [];
    const answers = await askStepFiles(
      {
        keepTaskDirs: async (tasks) => {
          asked.push(tasks);
          return [{ taskId: 'task-a', state: 'kept' }];
        },
      },
      'ws-1',
      'run-1',
      ['task-a', 'task-c'],
    );
    expect(asked).toEqual([
      [
        { taskId: 'task-a', workspaceId: 'ws-1', goalRunId: 'run-1' },
        { taskId: 'task-c', workspaceId: 'ws-1', goalRunId: 'run-1' },
      ],
    ]);
    expect([...answers]).toEqual([
      ['task-a', 'kept'],
      ['task-c', null],
    ]);
  });

  it('throws when the supervisor cannot be asked, or cannot answer', async () => {
    await expect(askStepFiles({}, 'ws-1', 'run-1', ['task-a'])).rejects.toThrow(
      'cannot be asked whether the steps’ files are there',
    );
    await expect(
      askStepFiles(
        {
          keepTaskDirs: async () => {
            throw new Error('the worker-supervisor is unreachable');
          },
        },
        'ws-1',
        'run-1',
        ['task-a'],
      ),
    ).rejects.toThrow('the worker-supervisor is unreachable');
  });
});
