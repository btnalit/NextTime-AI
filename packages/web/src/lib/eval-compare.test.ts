import type { EvalRunSummaryWire, EvalRunWire, EvalTrialWire } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  compareAssertions,
  endedRuns,
  firstDifferentCall,
  outcomeChange,
  runDifferences,
} from './eval-compare.js';

type Call = EvalTrialWire['calls'][number];

function call(seq: number, extra: Partial<Call> = {}): Call {
  return {
    seq,
    gatekeeperId: 'gk-1',
    gate: 'inventory',
    operation: 'hosts.get',
    mode: 'observe',
    params: { host: 'web', deep: { a: 1, b: [2, 3] } },
    ruleIndex: 0,
    answer: 'data',
    at: '2026-10-30T00:00:00.000Z',
    ...extra,
  };
}

const trial = (extra: Partial<EvalTrialWire>): EvalTrialWire =>
  ({ assertions: [], calls: [], environmentDigest: 'v1:a', ...extra }) as unknown as EvalTrialWire;

const run = (extra: Partial<EvalRunWire>): EvalRunWire =>
  ({
    suiteVersion: 3,
    workerDefinition: { id: 'wd', version: 1 },
    trials: [trial({})],
    ...extra,
  }) as unknown as EvalRunWire;

describe('lib/eval-compare (console batch 14d)', () => {
  it('says which way an assertion moved, and nothing when one run was not scored', () => {
    expect(outcomeChange('satisfied', 'satisfied')).toBe('same');
    expect(outcomeChange('unsatisfied', 'satisfied')).toBe('better');
    expect(outcomeChange('satisfied', 'unsatisfied')).toBe('worse');
    expect(outcomeChange('unsatisfied', 'undetermined')).toBe('changed');
    expect(outcomeChange(null, 'satisfied')).toBeNull();
    expect(outcomeChange('satisfied', null)).toBeNull();
  });

  it('pairs assertions by index, whatever order each trial lists them in', () => {
    const rows = compareAssertions(
      3,
      trial({
        assertions: [
          { index: 1, outcome: 'satisfied', note: null },
          { index: 0, outcome: 'unsatisfied', note: null },
        ],
      }),
      trial({
        assertions: [
          { index: 0, outcome: 'satisfied', note: null },
          { index: 1, outcome: 'satisfied', note: null },
        ],
      }),
    );
    expect(rows.map((row) => row.change)).toEqual(['better', 'same', null]);
  });

  it('finds the first call the two made differently, and not one written in another key order', () => {
    const same = trial({ calls: [call(1), call(2)] });
    expect(
      firstDifferentCall(
        same,
        trial({
          calls: [
            // Another time and key order are not another call.
            call(1, {
              at: '2026-10-31T00:00:00.000Z',
              params: { deep: { b: [2, 3], a: 1 }, host: 'web' },
            }),
            call(2),
          ],
        }),
      ),
    ).toBeNull();
    expect(firstDifferentCall(same, trial({ calls: [call(1)] }))).toBe(1);
    expect(firstDifferentCall(trial({}), same)).toBe(0);
    expect(
      firstDifferentCall(same, trial({ calls: [call(1), call(2, { answer: 'absent' })] })),
    ).toBe(1);
    expect(
      firstDifferentCall(same, trial({ calls: [call(1, { params: { host: 'api' } }), call(2)] })),
    ).toBe(0);
  });

  it('tells a changed Worker, suite or environment; an unreported environment is unknown', () => {
    expect(runDifferences(run({}), run({}))).toEqual({
      workerVersion: false,
      suiteVersion: false,
      environment: false,
    });
    expect(
      runDifferences(
        run({}),
        run({
          suiteVersion: 4,
          workerDefinition: { id: 'wd', version: 2 } as EvalRunWire['workerDefinition'],
          trials: [trial({ environmentDigest: 'v1:b' })],
        }),
      ),
    ).toEqual({ workerVersion: true, suiteVersion: true, environment: true });
    expect(
      runDifferences(run({}), run({ trials: [trial({ environmentDigest: null })] })).environment,
    ).toBeNull();
  });

  it('offers only runs whose trials have all ended', () => {
    const of = (id: string, extra: Partial<EvalRunSummaryWire>) =>
      ({ id, status: 'finished', running: 0, queued: 0, ...extra }) as EvalRunSummaryWire;
    expect(
      endedRuns([
        of('a', {}),
        of('b', { status: 'running', running: 1 }),
        of('c', { queued: 1 }),
        of('d', {}),
      ]).map((r) => r.id),
    ).toEqual(['a', 'd']);
  });
});
