import { PREDICATE_VALUE_MAX_BYTES } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { redactSuspectedSecrets } from '../../governance/redaction/index.js';
import {
  type ComparedValue,
  comparedValuesAgree,
  comparisonRefusal,
  readingComparison,
  takeComparedValue,
} from './compare.js';

const GATE = '00000000-0000-4000-8000-000000000003';
const MARK = '[redacted]';
const kept = (content: unknown) => redactSuspectedSecrets(content, { secretFields: true }).value;
const seen = (content: unknown, path: string, relation: 'equals' | 'same_set' = 'equals') =>
  takeComparedValue('observed', kept(content), path, relation);
const none = (code: string) => ({ kind: 'none', code });
const value = (given: unknown) => ({ kind: 'value', value: given });

describe('application/goal/compare (OC-1)', () => {
  const answer = {
    containers: [
      {
        name: 'web',
        state: 'running',
        cmd: 'run --password hunter2hunter2',
        env: ['TZ=UTC', 'API_KEY=abcdefghijklmnopqrstuvwxyz'],
      },
      { name: 'db', state: 'exited', cmd: 'postgres', env: [] },
    ],
    auth: { password: 'hunter2hunter2', user: 'ops' },
    version: '1.2.3',
    healthy: false,
    images: [],
  };

  describe('the value a side gives', () => {
    it('a scalar, a count, a list — an empty one included', () => {
      expect(seen(answer, 'version')).toEqual(value('1.2.3'));
      expect(seen(answer, 'healthy')).toEqual(value(false));
      expect(seen(answer, 'length(containers)')).toEqual(value(2));
      expect(seen(answer, 'containers[].name', 'same_set')).toEqual(value(['web', 'db']));
      expect(seen(answer, "containers[?state=='paused'].name", 'same_set')).toEqual(value([]));
      expect(seen(answer, 'images[].tag', 'same_set')).toEqual(value([]));
    });

    it.each([
      ['containers[0].cmd', 'equals'],
      ['containers[].cmd', 'same_set'],
      // Evaluated past a hidden place: the count would be 0 where it is 1.
      ["length(containers[?contains(cmd, 'hunter2hunter2')])", 'equals'],
      ["containers[?contains(cmd, 'postgres')].name", 'same_set'],
      ["containers[?contains(env, 'LANG=C')].name", 'same_set'],
      ['length(to_string(containers))', 'equals'],
      // Named by no field of the path, and by one named for a credential.
      ['length(values(auth))', 'equals'],
      ['contains(values(auth), `1`)', 'equals'],
      ['auth.password', 'equals'],
      ["auth.password == 'x'", 'equals'],
    ] as const)('%s reads a hidden place: not seen', (path, relation) => {
      expect(seen(answer, path, relation)).toEqual(none('observed_credential'));
    });

    it('a path that only passes by a hidden place sees what it reads', () => {
      expect(seen(answer, 'auth.user')).toEqual(value('ops'));
      expect(seen(answer, "containers[?state=='exited'].cmd", 'same_set')).toEqual(
        value(['postgres']),
      );
      expect(seen(answer, 'length(containers[].env)')).toEqual(value(2));
      // Found before the hidden one is looked at: true whatever that holds.
      expect(seen(answer, "contains(containers[0].env, 'TZ=UTC')")).toEqual(value(true));
    });

    it('a path that writes the mark itself sees nothing', () => {
      expect(seen(answer, `version && '${MARK}'`)).toEqual(none('observed_credential'));
      expect(seen(answer, `[version, '${MARK}']`, 'same_set')).toEqual(none('observed_credential'));
    });

    it('a mark the gate put there, and one in a field’s name, count as the platform’s own', () => {
      const masked = { rows: [{ cmd: `run ${MARK}`, n: 'a' }], labels: { [MARK]: 1, tier: 2 } };
      expect(seen(masked, "length(rows[?contains(cmd, 'x')])")).toEqual(
        none('observed_credential'),
      );
      expect(seen(masked, 'rows[].n', 'same_set')).toEqual(value(['a']));
      expect(seen(masked, 'length(keys(labels))')).toEqual(none('observed_credential'));
      expect(seen(masked, 'length(labels)')).toEqual(none('observed_credential'));
      expect(seen(masked, 'labels.tier')).toEqual(value(2));
    });

    it('a value that looks like a credential only once it is taken is not seen', () => {
      const parts = { p: ['password=', 'hunter2hunter2'] };
      expect(kept(parts)).toEqual(parts);
      expect(seen(parts, "join('', p)")).toEqual(none('observed_credential'));
    });

    it('a field no object has, then nothing selected, each side with its own codes', () => {
      expect(seen(answer, "containers[?status=='exited'].name", 'same_set')).toEqual(
        none('observed_field_never_there'),
      );
      expect(seen(answer, "length(containers[?status=='exited'])")).toEqual(
        none('observed_field_never_there'),
      );
      expect(takeComparedValue('reading', { totals: 3 }, 'total', 'equals')).toEqual(
        none('reading_field_never_there'),
      );
      expect(takeComparedValue('reading', { total: null }, 'total', 'equals')).toEqual(
        none('reading_nothing_selected'),
      );
      expect(seen(answer, 'images[0]')).toEqual(none('observed_nothing_selected'));
      expect(seen(answer, 'sum(containers[].name)')).toEqual(none('observed_nothing_selected'));
      expect(seen(null, 'length(containers)')).toEqual(none('observed_nothing_selected'));
    });

    it('what the relation does not take is not comparable', () => {
      const data = { one: 1, list: ['a'], flags: [true], mixed: ['a', null], deep: [['a']], o: {} };
      expect(seen(data, 'list', 'equals')).toEqual(none('not_comparable'));
      expect(seen(data, 'o', 'equals')).toEqual(none('not_comparable'));
      for (const path of ['one', 'flags', 'mixed', 'deep', 'o']) {
        expect(seen(data, path, 'same_set'), path).toEqual(none('not_comparable'));
      }
      expect(seen({ id: 2 ** 53 }, 'id')).toEqual(none('not_comparable'));
      expect(seen({ id: 2 ** 53 - 1 }, 'id')).toEqual(value(2 ** 53 - 1));
      expect(seen(JSON.parse('{"id":1e400}'), 'id')).toEqual(none('not_comparable'));
      expect(seen({ id: 1e300 / 3 + 0.5 }, 'id')).toEqual(none('not_comparable'));
      expect(seen({ ratio: 0.1 }, 'ratio')).toEqual(value(0.1));
    });

    it('a value may be as long as a predicate’s, in bytes', () => {
      const text = '好'.repeat((PREDICATE_VALUE_MAX_BYTES - 2) / 3);
      expect(seen({ text }, 'text')).toEqual(value(text));
      expect(seen({ text: `${text}abc` }, 'text')).toEqual(none('observed_value_too_long'));
      const list = Array.from({ length: 400 }, (_, i) => `name-${1000 + i}`);
      expect(JSON.stringify(list.slice(0, 341)).length).toBe(4093);
      expect(seen({ list: list.slice(0, 341) }, 'list', 'same_set').kind).toBe('value');
      expect(seen({ list: list.slice(0, 342) }, 'list', 'same_set')).toEqual(
        none('observed_value_too_long'),
      );
    });
  });

  it.each([
    ['equals', 'a', 'a', true],
    ['equals', 1, 1.0, true],
    ['equals', 1, '1', false],
    ['equals', false, 0, false],
    ['same_set', ['a', 'b', 'a'], ['b', 'a'], true],
    ['same_set', [], [], true],
    ['same_set', [], ['a'], false],
    ['same_set', ['a'], [], false],
    ['same_set', [1], ['1'], false],
  ] as const)('%s %j %j → %s', (relation, reading, observed, agree) => {
    expect(comparedValuesAgree(relation, reading as ComparedValue, observed as ComparedValue)).toBe(
      agree,
    );
  });

  it('what a person is shown: both values, and what each list has alone, once', () => {
    expect(readingComparison('equals', 1, 2)).toEqual({
      reading: 1,
      observed: 2,
      onlyInReading: null,
      onlyInObserved: null,
    });
    expect(readingComparison('same_set', ['a', 'x', 'x'], ['a', 'b'])).toEqual({
      reading: ['a', 'x', 'x'],
      observed: ['a', 'b'],
      onlyInReading: ['x'],
      onlyInObserved: ['b'],
    });
    expect(readingComparison('equals', 1, undefined)).toBeNull();
    expect(readingComparison('same_set', 'a', ['a'])).toBeNull();
  });

  it('a declaration is looked at again before every look: its paths, and the literals in them', () => {
    const compare = {
      reading: { path: 'total' },
      observe: { gatekeeperId: GATE, operation: 'svc.list', path: 'length(items)' },
      relation: 'equals' as const,
    };
    const observing = (path: string) => ({ ...compare, observe: { ...compare.observe, path } });
    expect(comparisonRefusal(compare)).toBeNull();
    expect(comparisonRefusal(observing('length(@)'))).toBe('path_refused');
    expect(comparisonRefusal({ ...compare, reading: { path: '@' } })).toBe('path_refused');
    const literal = "length(items[?cmd=='password=hunter2hunter2'])";
    expect(comparisonRefusal(observing(literal))).toBe('credentials_in_path');
    expect(comparisonRefusal({ ...compare, reading: { path: literal } })).toBe(
      'credentials_in_path',
    );
  });
});
