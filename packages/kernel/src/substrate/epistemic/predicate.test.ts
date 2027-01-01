import { EVAL_ASSERTION_ROOTS, type Predicate, evalCallCountPath } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  PREDICATE_EMPTY_PROBES,
  PREDICATE_REFUSAL_ANSWERS,
  type PredicateLintBudget,
  bindingPathProblems,
  bindingSchemaProblems,
  comparePathProblems,
  documentPathProblems,
  evaluatePredicate,
  lintPredicate,
  pathLiterals,
  pathSchemaTypes,
  pathSelects,
  pathVisits,
  pathWeighsValues,
  predicateRefusalProbes,
  readsFieldNeverThere,
  selectPath,
} from './predicate.js';

const outcome = (predicate: Predicate, data: unknown) => evaluatePredicate(predicate, data).outcome;

describe('substrate/epistemic predicate (S11 GO3d)', () => {
  const result = {
    state: 'applied',
    revision: 7,
    startedAt: '2026-10-17T05:00:00Z',
    tags: ['a', 'b'],
    items: [
      { id: 'x', status: 'done' },
      { id: 'y', status: 'open' },
    ],
    note: 'restarted by request 42',
  };

  it('judges each comparison on what its path reads', () => {
    expect(outcome({ path: 'state', op: 'eq', value: 'applied' }, result)).toBe('satisfied');
    expect(outcome({ path: 'state', op: 'ne', value: 'applied' }, result)).toBe('unsatisfied');
    expect(outcome({ path: 'revision', op: 'gte', value: 7 }, result)).toBe('satisfied');
    expect(outcome({ path: 'revision', op: 'gt', value: 7 }, result)).toBe('unsatisfied');
    expect(outcome({ path: 'revision', op: 'lt', value: 8 }, result)).toBe('satisfied');
    expect(outcome({ path: 'revision', op: 'lte', value: 6 }, result)).toBe('unsatisfied');
    expect(outcome({ path: 'startedAt', op: 'gt', value: '2026-10-17T04:59:59Z' }, result)).toBe(
      'satisfied',
    );
    expect(outcome({ path: 'tags', op: 'contains', value: 'b' }, result)).toBe('satisfied');
    expect(outcome({ path: 'note', op: 'contains', value: 'request 42' }, result)).toBe(
      'satisfied',
    );
    expect(outcome({ path: "items[?status=='done'].id", op: 'eq', value: ['x'] }, result)).toBe(
      'satisfied',
    );
    expect(
      outcome({ path: 'items[0]', op: 'eq', value: { status: 'done', id: 'x' } }, result),
    ).toBe('satisfied');
    expect(outcome({ path: 'missing', op: 'exists' }, result)).toBe('unsatisfied');
    expect(outcome({ path: 'missing', op: 'eq', value: null }, result)).toBe('satisfied');
  });

  it('an answerless comparison is undetermined, and not of it stays undetermined', () => {
    const mismatch: Predicate = { path: 'state', op: 'gt', value: 3 };
    expect(evaluatePredicate(mismatch, result)).toEqual({
      outcome: 'undetermined',
      undetermined: ['state: gt needs two numbers or two strings'],
    });
    expect(outcome({ not: mismatch }, result)).toBe('undetermined');
    expect(outcome({ path: 'missing', op: 'gt', value: 3 }, result)).toBe('undetermined');
    expect(outcome({ not: { path: 'missing', op: 'contains', value: 'x' } }, result)).toBe(
      'undetermined',
    );
    // A path that fails on this result (length of nothing) is undetermined too.
    const failing = evaluatePredicate({ path: 'length(missing)', op: 'gt', value: 0 }, result);
    expect(failing.outcome).toBe('undetermined');
    expect(failing.undetermined[0]).toMatch(/^length\(missing\): /);
  });

  it('all, any and not follow three-valued logic', () => {
    const yes: Predicate = { path: 'state', op: 'eq', value: 'applied' };
    const no: Predicate = { path: 'state', op: 'eq', value: 'other' };
    const unknown: Predicate = { path: 'state', op: 'gt', value: 1 };
    expect(outcome({ all: [yes, yes] }, result)).toBe('satisfied');
    expect(outcome({ all: [yes, unknown] }, result)).toBe('undetermined');
    expect(outcome({ all: [unknown, no] }, result)).toBe('unsatisfied');
    expect(outcome({ any: [no, yes] }, result)).toBe('satisfied');
    expect(outcome({ any: [no, unknown] }, result)).toBe('undetermined');
    expect(outcome({ any: [no, no] }, result)).toBe('unsatisfied');
    expect(outcome({ not: no }, result)).toBe('satisfied');
    expect(outcome({ not: { all: [yes, unknown] } }, result)).toBe('undetermined');
  });

  it('never throws on any result', () => {
    const predicate: Predicate = {
      all: [
        { path: 'items[0].id', op: 'eq', value: 'x' },
        { path: 'length(items)', op: 'gte', value: 1 },
      ],
    };
    for (const data of [null, 0, 'text', true, [], [1, 2], {}, { items: 'not a list' }]) {
      expect(() => evaluatePredicate(predicate, data)).not.toThrow();
      expect(outcome(predicate, data)).not.toBe('satisfied');
    }
  });

  describe('the lint', () => {
    it('accepts a predicate that needs the target to show something', () => {
      expect(lintPredicate({ path: 'state', op: 'eq', value: 'applied' })).toEqual([]);
      expect(
        lintPredicate({
          all: [
            { path: "items[?id=='x'] | [0].status", op: 'eq', value: 'done' },
            { path: 'revision', op: 'gte', value: 7 },
          ],
        }),
      ).toEqual([]);
      // A count of what the filter kept — not of whatever `items` holds (review #493).
      expect(
        lintPredicate({ path: "items[?status=='done'] | length(@)", op: 'gt', value: 0 }),
      ).toEqual([]);
    });

    it('refuses a path that does not compile, reads only literals, or goes through the prototype', () => {
      expect(lintPredicate({ path: 'items[', op: 'exists' })[0]).toMatch(
        /^path "items\[" is not a JMESPath expression: /,
      );
      // Legacy 645: JSONPath is what real models write when they guess (propose_goal's description
      // now says JMESPath); it does not compile.
      for (const path of ['$.state', '$..id', '$.data.items[0].id']) {
        expect(lintPredicate({ path, op: 'exists' })[0], path).toMatch(
          /is not a JMESPath expression: /,
        );
      }
      expect(lintPredicate({ path: '`1`', op: 'eq', value: 1 })).toEqual([
        'path "`1`" reads nothing from the observation\'s result',
      ]);
      expect(lintPredicate({ path: '`{"a": 1}`.a', op: 'eq', value: 1 })).toEqual([
        'path "`{"a": 1}`.a" reads nothing from the observation\'s result',
      ]);
      expect(lintPredicate({ path: "'text'", op: 'exists' })).toHaveLength(1);
      expect(lintPredicate({ path: 'a.__proto__', op: 'exists' })).toEqual([
        'path "a.__proto__" goes through __proto__',
      ]);
      expect(lintPredicate({ path: 'constructor.name', op: 'eq', value: 'Object' })).toEqual([
        'path "constructor.name" goes through constructor',
      ]);
    });

    it('refuses a path that reads the result as a whole instead of a named field (review #493)', () => {
      // The review's table: each holds on a refusal like {error, code} as well as on the effect.
      const shapeReads: Predicate[] = [
        { path: 'length(keys(@))', op: 'gt', value: 1 },
        {
          all: [
            { path: 'type(@)', op: 'eq', value: 'object' },
            { path: 'length(keys(@))', op: 'gte', value: 2 },
          ],
        },
        { path: 'foo || length(keys(@)) > `1`', op: 'eq', value: true },
        { path: 'length(values(@))', op: 'gte', value: 2 },
        { path: 'length(*)', op: 'gt', value: 1 },
        { path: 'length(to_string(@))', op: 'gt', value: 40 },
        { path: 'keys(@)', op: 'contains', value: 'status' },
        // And the rest of the class: the root itself, a position, a projection of it.
        { path: '@', op: 'exists' },
        { path: 'type(@)', op: 'ne', value: 'number' },
        { path: 'not_null(@)', op: 'exists' },
        { path: '[0]', op: 'exists' },
        { path: '[*]', op: 'contains', value: 'x' },
        { path: '*', op: 'contains', value: 'applied' },
        { path: 'sort(keys(@))[0]', op: 'eq', value: 'code' },
        { path: '[@, state]', op: 'exists' },
        { path: '{a: @}.a', op: 'exists' },
      ];
      for (const predicate of shapeReads) {
        const problems = lintPredicate(predicate);
        expect(problems.length, JSON.stringify(predicate)).toBeGreaterThan(0);
        for (const problem of problems) {
          expect(problem, JSON.stringify(predicate)).toMatch(
            /reads the result as a whole \(@, \*, keys, values or a position\) instead of a named field|every branch of \|\| and && must read a named field/,
          );
        }
      }
      expect(lintPredicate({ path: 'state || `"applied"`', op: 'eq', value: 'applied' })).toEqual([
        'path "state || `"applied"`": every branch of || and && must read a named field',
      ]);
      expect(
        lintPredicate({ path: 'foo || length(keys(@)) > `1`', op: 'eq', value: true }),
      ).toEqual([
        'path "foo || length(keys(@)) > `1`" reads the result as a whole (@, *, keys, values or a position) instead of a named field — it would hold on almost any answer',
      ]);
    });

    it('accepts @, *, keys and positions below a named field — right of a field, a projection, a filter or a pipe', () => {
      const anchored: Predicate[] = [
        { path: "items[?name=='svc'] | length(@)", op: 'gt', value: 0 },
        { path: '@.state', op: 'eq', value: 'applied' },
        { path: '[0].status', op: 'eq', value: 'done' },
        { path: '[*].status', op: 'contains', value: 'done' },
        { path: '*.state', op: 'contains', value: 'applied' },
        { path: 'services.* | [0].state', op: 'eq', value: 'running' },
        { path: 'items[0]', op: 'eq', value: 'web' },
        { path: 'state || status', op: 'eq', value: 'applied' },
        { path: "items[?state=='up'] | length(@) > `2`", op: 'eq', value: true },
      ];
      for (const predicate of anchored) {
        expect(lintPredicate(predicate), JSON.stringify(predicate)).toEqual([]);
      }
    });

    it('refuses a predicate a result that says nothing about the target satisfies', () => {
      const tautologies: Predicate[] = [
        { not: { path: 'error', op: 'exists' } },
        { path: 'to_string(items)', op: 'exists' },
        { path: 'type(state)', op: 'exists' },
        { path: 'status', op: 'ne', value: 'failed' },
        { path: 'missing', op: 'eq', value: null },
        {
          any: [
            { path: 'state', op: 'eq', value: 'applied' },
            { not: { path: 'state', op: 'exists' } },
          ],
        },
      ];
      for (const predicate of tautologies) {
        const problems = lintPredicate(predicate);
        expect(problems, JSON.stringify(predicate)).toHaveLength(1);
        expect(problems[0]).toMatch(
          /^the predicate holds on .* without the observation showing the target$/,
        );
      }
      // Every probe says nothing: none of them satisfies a predicate the lint accepts.
      for (const probe of [
        ...PREDICATE_EMPTY_PROBES,
        ...predicateRefusalProbes(new Set(['state'])),
      ]) {
        expect(outcome({ path: 'state', op: 'eq', value: 'applied' }, probe)).not.toBe('satisfied');
      }
    });

    it('builds its refusal probes from fields the predicate does not read: several keys, long strings, a list', () => {
      const read = new Set(['error', 'code', 'state']);
      const probes = predicateRefusalProbes(read);
      const objects = probes.filter(
        (probe): probe is Record<string, unknown> =>
          typeof probe === 'object' && probe !== null && !Array.isArray(probe),
      );
      expect(objects.length).toBeGreaterThanOrEqual(2);
      for (const probe of objects) {
        expect(Object.keys(probe).length).toBeGreaterThanOrEqual(2);
        expect(Object.keys(probe).some((key) => read.has(key))).toBe(false);
      }
      expect(JSON.stringify(probes)).toMatch(/"[^"]{80,}"/);
      expect(probes.some((probe) => Array.isArray(probe) && probe.length >= 2)).toBe(true);
      // A predicate that names every refusal key still gets them, on made-up keys (review #493).
      const all = new Set([
        'error',
        'code',
        'reason',
        'message',
        'detail',
        'found',
        'ok',
        'result',
        'data',
        'info',
        'meta',
        'value',
        '__nexttime_refusal_0__',
      ]);
      const made = predicateRefusalProbes(all);
      expect(made).toHaveLength(4);
      for (const probe of made.filter((p) => !Array.isArray(p))) {
        expect(Object.keys(probe as object).length).toBeGreaterThanOrEqual(2);
        expect(Object.keys(probe as object).some((key) => all.has(key))).toBe(false);
      }
    });

    it('refuses a predicate that holds whatever the field it reads is, and accepts one that tests a value', () => {
      const anyValue: Predicate[] = [
        { path: 'length(items)', op: 'gte', value: 0 },
        { path: 'length(items)', op: 'ne', value: -1 },
        { path: "ends_with(name, '')", op: 'eq', value: true },
      ];
      for (const predicate of anyValue) {
        const problems = lintPredicate(predicate);
        expect(problems, JSON.stringify(predicate)).toHaveLength(1);
        expect(problems[0]).toMatch(
          /^the predicate holds whatever ".+" is \(empty, false, zero or unrelated\) — it does not test its value$/,
        );
      }
      // Each holds on only some of the probe values: whether that proves the effect is for the
      // plan author to weigh, and the confirmation card shows it.
      const tests: Predicate[] = [
        { path: 'status', op: 'exists' },
        { path: 'enabled', op: 'eq', value: false },
        { path: 'revision', op: 'gte', value: 7 },
        { path: 'count', op: 'eq', value: 0 },
      ];
      for (const predicate of tests) {
        expect(lintPredicate(predicate), JSON.stringify(predicate)).toEqual([]);
      }
    });

    it('refuses a shape test at a place below the root — the review table, a wrapper or deeper (review #493)', () => {
      // The delta review's table: each held on {result: {found: false}, data: {found: false}}.
      const negative = {
        result: { found: false, reason: 'not there' },
        data: { found: false, reason: 'x' },
      };
      const table: Predicate[] = [
        { path: 'length(result)', op: 'gt', value: 0 },
        { path: 'length(data)', op: 'gte', value: 1 },
        { path: 'length(keys(data))', op: 'gt', value: 1 },
        { path: 'merge(data, `{}`)', op: 'ne', value: {} },
      ];
      // And the rest of the class, at any depth and through any construct that reaches a place.
      const shapes: Predicate[] = [
        ...table,
        { path: 'type(result)', op: 'eq', value: 'object' },
        { path: 'length(to_string(result))', op: 'gt', value: 5 },
        { path: 'length(values(data))', op: 'gt', value: 0 },
        { path: 'length(data.*)', op: 'gt', value: 0 },
        { path: 'length(data[])', op: 'gt', value: 0 },
        { path: 'result | length(@)', op: 'gt', value: 0 },
        { path: 'result | keys(@) | length(@)', op: 'gt', value: 0 },
        { path: 'result.state || length(result)', op: 'gt', value: 0 },
        { path: 'length(data.result.items)', op: 'gt', value: 0 },
        { path: 'length(sort_by(data.items, &name))', op: 'gt', value: 0 },
        { path: 'length(a[*].b)', op: 'gt', value: 0 },
        { path: 'length(items[*] | [0])', op: 'gt', value: 0 },
        { path: 'length(items)', op: 'gte', value: 1 },
        { path: 'length(items)', op: 'eq', value: 1 },
        {
          any: [
            { path: 'state', op: 'eq', value: 'running' },
            { path: 'length(result)', op: 'gt', value: 0 },
          ],
        },
      ];
      for (const predicate of shapes) {
        const problems = lintPredicate(predicate);
        expect(problems, JSON.stringify(predicate)).toHaveLength(1);
        expect(problems[0], JSON.stringify(predicate)).toMatch(
          /^the predicate holds (on .* — it would pass without the observation showing the target|whatever ".+" is \(empty, false, zero or unrelated\) — it does not test its value)$/,
        );
      }
      for (const predicate of table) {
        expect(outcome(predicate, negative), JSON.stringify(predicate)).toBe('satisfied');
      }
      expect(lintPredicate({ path: 'length(result)', op: 'gt', value: 0 })).toEqual([
        'the predicate holds on {"result":{"error":false}} — it would pass without the observation showing the target',
      ]);
      // A tautology below the root, too.
      expect(lintPredicate({ path: 'length(data.items)', op: 'gte', value: 0 })).toHaveLength(1);
    });

    it('refuses a predicate a refusal answer satisfies — exists error, and nine refusal keys at once (review #493)', () => {
      const nine = [
        'error',
        'code',
        'reason',
        'message',
        'detail',
        'found',
        'ok',
        'result',
        'data',
      ];
      const refused: Predicate[] = [
        { any: nine.map((path) => ({ path, op: 'exists' as const })) },
        { path: 'error', op: 'exists' },
        {
          any: [
            { path: 'error', op: 'exists' },
            { path: 'status', op: 'exists' },
          ],
        },
        { path: 'not_null(status, error)', op: 'exists' },
        { path: 'type(error)', op: 'eq', value: 'string' },
        // Below a wrapper too, once something else makes it more than `exists` leaves.
        {
          any: [
            { path: 'result.state', op: 'eq', value: 'running' },
            { path: 'result.error', op: 'exists' },
          ],
        },
      ];
      for (const predicate of refused) {
        const problems = lintPredicate(predicate);
        expect(problems, JSON.stringify(predicate)).toHaveLength(1);
        expect(problems[0], JSON.stringify(predicate)).toMatch(
          /^the predicate holds on .*(error|found|ok).* — it would pass without the observation showing the target$/,
        );
      }
      for (const answer of PREDICATE_REFUSAL_ANSWERS) {
        expect(outcome({ path: 'state', op: 'eq', value: 'applied' }, answer)).toBe('unsatisfied');
      }
    });

    it('exempts only exists on a plain field path from the place probes (review #493)', () => {
      // Each measures a place or is a count: probed like any other leaf, and refused.
      const measured: Predicate[] = [
        { path: 'keys(data)[0]', op: 'exists' },
        { path: 'values(result)[0]', op: 'exists' },
        { path: 'to_array(result)[0]', op: 'exists' },
        { path: 'not_null(result.id, result.error)', op: 'exists' },
        { path: 'data.items[0]', op: 'exists' },
        { path: 'data.items[-1]', op: 'exists' },
        { path: 'items[*]', op: 'exists' },
        {
          any: [
            { path: 'status', op: 'exists' },
            { path: 'items[0]', op: 'exists' },
          ],
        },
      ];
      for (const predicate of measured) {
        expect(lintPredicate(predicate), JSON.stringify(predicate)).toHaveLength(1);
      }
      const plain: Predicate[] = [
        { path: 'status', op: 'exists' },
        { path: 'data.id', op: 'exists' },
        {
          all: [
            { path: 'id', op: 'exists' },
            { path: 'spec.name', op: 'exists' },
          ],
        },
      ];
      for (const predicate of plain) {
        expect(lintPredicate(predicate), JSON.stringify(predicate)).toEqual([]);
      }
    });

    it('refuses an absence and a text order on its own, and lets a test of a value carry them', () => {
      const refused: Predicate[] = [
        { path: 'length(items)', op: 'eq', value: 0 },
        { path: "items[?id=='x'] | length(@)", op: 'eq', value: 0 },
        { path: 'result.found', op: 'eq', value: false },
        { not: { path: "items[?id=='x']", op: 'contains', value: { id: 'x' } } },
        { path: 'version', op: 'gte', value: '1.2.0' },
        { path: 'name', op: 'lte', value: 'zzz' },
        { path: 'message', op: 'contains', value: ' ' },
      ];
      for (const predicate of refused) {
        expect(lintPredicate(predicate), JSON.stringify(predicate)).toHaveLength(1);
      }
      const accepted: Predicate[] = [
        { path: 'status', op: 'eq', value: 'running' },
        { path: 'result.state', op: 'eq', value: 'running' },
        { path: "items[?name=='svc'] | length(@)", op: 'eq', value: 1 },
        { path: "items[?name=='svc'] | length(@)", op: 'gt', value: 0 },
        { path: "length(replicas[?state=='ready'])", op: 'gte', value: 3 },
        { path: 'sort_by(items, &name)[0].name', op: 'eq', value: 'svc' },
        { path: 'tags', op: 'contains', value: 'prod' },
        { path: 'message', op: 'contains', value: 'restarted' },
        { path: 'data.id', op: 'exists' },
        {
          all: [
            { path: 'id', op: 'exists' },
            { path: 'name', op: 'exists' },
          ],
        },
        {
          all: [
            { path: 'state', op: 'eq', value: 'running' },
            { path: 'version', op: 'gte', value: '1.2.0' },
          ],
        },
        {
          all: [
            { path: 'state', op: 'eq', value: 'up' },
            { path: 'length(items)', op: 'gt', value: 0 },
          ],
        },
      ];
      for (const predicate of accepted) {
        expect(lintPredicate(predicate), JSON.stringify(predicate)).toEqual([]);
      }
    });

    it('bounds its own work — per predicate and, through a shared budget, per plan', () => {
      const tooDeep = { path: `a${'.b'.repeat(70)}`, op: 'eq', value: 1 } satisfies Predicate;
      expect(lintPredicate(tooDeep)).toEqual([
        'the predicate reads too many places in the result for the lint to check — test fewer fields',
      ]);
      const wide: Predicate = {
        all: Array.from({ length: 8 }, (_, i) => ({
          path: `result.field${i}`,
          op: 'eq' as const,
          value: i,
        })),
      };
      expect(lintPredicate(wide)).toEqual([]);
      const budget: PredicateLintBudget = { remaining: 40_000 };
      expect(lintPredicate(wide, budget)).toEqual([]);
      const left = budget.remaining;
      expect(left).toBeLessThan(40_000);
      expect(left).toBeGreaterThan(0);
      // The next one no longer fits: refused, and nothing more is spent.
      expect(lintPredicate(wide, budget)).toEqual([
        "the plan's predicates together read too many places for the lint to check — test fewer fields",
      ]);
      expect(budget.remaining).toBe(left);
    });
  });
});

describe('binding paths (S11 GO5d-1)', () => {
  it('bindingPathProblems: compiles, reads something, no reserved field — anchoring is not asked', () => {
    for (const path of ['hosts[0]', '@', 'length(hosts)', '[0]', 'items[?ok].name', 'a || b']) {
      expect(bindingPathProblems(path), path).toEqual([]);
    }
    expect(bindingPathProblems('`1`')).toEqual(['path "`1`" reads nothing from the output']);
    expect(bindingPathProblems('a.constructor')).toEqual([
      'path "a.constructor" goes through constructor',
    ]);
    expect(bindingPathProblems('a[')[0]).toMatch(/^path "a\[" is not a JMESPath expression/);
    expect(bindingPathProblems('$.hosts[0]')[0]).toMatch(/is not a JMESPath expression/);
  });

  it('a path that repeats a part again and again is refused, and not evaluated', () => {
    for (const path of [
      `@${' | [@, @]'.repeat(40)}`,
      `name${" | join('', [@, @])".repeat(20)}`,
      `items[*]${'.[@, @]'.repeat(20)}`,
    ]) {
      expect(bindingPathProblems(path), path).toEqual([
        `path "${path}" does or repeats too much on what it reads — take fewer fields, and join with a written separator`,
      ]);
      expect(selectPath({ name: 'web', items: [1] }, path), path).toEqual({
        found: false,
        error: expect.stringContaining('does or repeats too much on what it reads'),
      });
    }
    const wide = `items[*].{${Array.from({ length: 30 }, (_, i) => `f${i}: f${i}`).join(', ')}}`;
    expect(bindingPathProblems(wide)).toEqual([]);
  });

  it('refuses what grows without a place the lint sees: a constant, a nested text, one text by another', () => {
    for (const path of [
      `status == name${' | [@, @]'.repeat(12)}`,
      `name${' | to_string([@])'.repeat(12)}`,
      `${'to_string(['.repeat(12)}name${'])'.repeat(12)}`,
      `items[*].['${'x'.repeat(300)}']${' | [@, @]'.repeat(4)}`,
      'join(name, items)',
      `[${Array(5).fill('contains(name, note)').join(', ')}]`,
    ]) {
      const [refused] = bindingPathProblems(path);
      expect(refused, path).toContain('does or repeats too much on what it reads');
      // A predicate's path is held to the same rule.
      expect(lintPredicate({ path, op: 'eq', value: 'x' }), path).toEqual([refused]);
    }
    for (const path of [
      "users[?state=='up' && role=='admin'].{name: name, role: role, tags: join(', ', tags)} | [0]",
      'items[*].{id: id, hosts: hosts[*].{name: name, address: address, zone: zone}}',
      'to_string({hosts: hosts, count: length(hosts)})',
      'contains(names, name)',
    ]) {
      expect(bindingPathProblems(path), path).toEqual([]);
    }
  });

  it('refuses what does too much on every value and repeats nothing', () => {
    for (const path of [
      `items[*].${'['.repeat(200)}@${']'.repeat(200)}`,
      `items[*].${'{a: '.repeat(130)}@${'}'.repeat(130)}`,
      `items[?${'!'.repeat(300)}@]`,
      `[a, b, c, d] | [*].${'['.repeat(40)}@${']'.repeat(40)}`,
      `map(&${'['.repeat(40)}@${']'.repeat(40)}, [a, b, c, d][])`,
      `sort_by(items, &length(${'['.repeat(10)}@${']'.repeat(10)}))`,
    ]) {
      const [refused] = bindingPathProblems(path);
      expect(refused, path).toContain('does or repeats too much on what it reads');
      expect(lintPredicate({ path, op: 'eq', value: 'x' }), path).toEqual([refused]);
      expect(selectPath({ items: [1] }, path).found, path).toBe(false);
    }
  });

  it('pathVisits: what follows a stage goes over all that stage makes', () => {
    for (const [path, visits] of [
      ['a', 1],
      ['a.b', 2],
      ['a[*].[[@]]', 5],
      ['{x: a, y: b}', 3],
      ['a[?b == c].d', 7],
      ['[a, b] | [@, @]', 9],
      // A function goes over all of its argument, an expression over each element of it.
      ['sort([a, b])', 5],
      ['map(&[[@]], [a, b])', 11],
      ['sort_by(a, &b)', 18],
      // What an expression makes, it makes for each element of the other argument.
      ['map(&[@, @], [a, b, c]) | [@]', 34],
    ] as const) {
      expect(pathVisits(path), path).toBe(visits);
    }
  });

  it('refuses an expression handed on as a value, or taken from the data: it could be applied to itself', () => {
    for (const path of [
      '[&([1] && map([0], [[[0], [1][1:]], [[0], [1][1:]]])), hosts] | map([0], [@])',
      'map(not_null(&name), items)',
      'sort_by(items, key)',
      '[to_string(&name), name]',
      // Within an expression that is itself in its place.
      'map(&map(key, @), items)',
      'map(&join(name, @), items)',
    ]) {
      const [refused] = bindingPathProblems(path);
      expect(refused, path).toContain('does or repeats too much on what it reads');
      expect(lintPredicate({ path, op: 'eq', value: 'x' }), path).toEqual([refused]);
      expect(pathVisits(path), path).toBe(0);
    }
    for (const path of ['map(&name, items)', 'max_by(items, &size).name', 'min_by(items, &size)']) {
      expect(bindingPathProblems(path), path).toEqual([]);
    }
  });

  it('refuses one text looked for at the start of a longer one', () => {
    const path = `starts_with(join('', [${Array(5).fill('a').join(', ')}]), b)`;
    expect(bindingPathProblems(path)[0]).toContain('does or repeats too much on what it reads');
    for (const plain of ["starts_with(name, 'web')", 'starts_with(name, prefix)']) {
      expect(bindingPathProblems(plain), plain).toEqual([]);
    }
  });

  it('weighs a nested expression once: the check does not double at each level', () => {
    let path = '@';
    for (let level = 0; level < 60; level += 1) path = `map(&${path}, @)`;
    expect(bindingPathProblems(path)).toEqual([]);
  });

  it('pathWeighsValues: a filter, a comparison or a function weighs; a plain selection does not', () => {
    for (const path of ['a.b[0]', 'a[*].b', '*.host', '[a, b] | [0]', '{x: a}', 'a[]', '@']) {
      expect(pathWeighsValues(path), path).toBe(false);
    }
    for (const path of ['a[?b]', "a == 'x'", '!a', 'a && b', 'a || b', 'length(a)', '{x: a > b}']) {
      expect(pathWeighsValues(path), path).toBe(true);
    }
  });

  it('bindingSchemaProblems follows a plain path only as far as the schema says', () => {
    const schema = {
      type: 'object',
      properties: {
        hosts: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' } },
            additionalProperties: false,
          },
        },
        open: { type: 'object' },
        any: {},
      },
      additionalProperties: false,
    } as const;
    expect(bindingSchemaProblems('hosts[0].name', schema)).toEqual([]);
    expect(bindingSchemaProblems('open.x.y[3]', schema)).toEqual([]);
    expect(bindingSchemaProblems('any[0].x', schema)).toEqual([]);
    // Not a plain path: nothing claimed.
    expect(bindingSchemaProblems('hosts[*].nope', schema)).toEqual([]);
    expect(bindingSchemaProblems('hosts[0].nope', schema)).toEqual([
      'path "hosts[0].nope": the output schema does not declare "nope" in hosts[0]',
    ]);
    expect(bindingSchemaProblems('missing', schema)).toEqual([
      'path "missing": the output schema does not declare "missing" in the output',
    ]);
    expect(bindingSchemaProblems('hosts.name', schema)).toEqual([
      'path "hosts.name": hosts is not an object in the output schema',
    ]);
  });

  it('selectPath: a value, nothing (null is nothing), or the error a path raised on this data', () => {
    expect(selectPath({ hosts: ['a', 'b'] }, 'hosts[1]')).toEqual({ found: true, value: 'b' });
    expect(selectPath({ hosts: [] }, 'hosts[0]')).toEqual({ found: false, error: null });
    expect(selectPath({ a: null }, 'a')).toEqual({ found: false, error: null });
    expect(selectPath({ a: 0 }, 'a')).toEqual({ found: true, value: 0 });
    const failed = selectPath({ a: 'x' }, 'length(a.b.c) > `1` && abs(a)');
    expect(failed.found).toBe(false);
    expect(failed.found === false && failed.error).toBeTruthy();
  });
});

describe("document paths (S10 E3-1b: an evaluation case's assertions)", () => {
  const roots = EVAL_ASSERTION_ROOTS;
  it('takes a path that starts at one of the roots, an absence and a filter included', () => {
    for (const path of [
      'result.summary',
      'result.output.hosts[0].name',
      "result.output.hosts[?name=='web-1'] | length(@)",
      evalCallCountPath('6b0e2f1e-3d4a-4c4e-9a8b-0d2c4e6f8a1b', "it's `odd`"),
      'length(calls)',
      'calls[0].params.host',
      'result.summary || calls[0].operation',
    ]) {
      expect(documentPathProblems(path, roots), path).toEqual([]);
    }
  });

  it('refuses a path that reads the document itself, another field, or nothing', () => {
    expect(documentPathProblems('summary', roots)).toEqual([
      'path "summary" reads "summary" — the document has only result and calls',
    ]);
    expect(documentPathProblems('result.ok || outcome', roots)[0]).toMatch(/reads "outcome"/);
    for (const path of ['@', 'keys(@)', '[0]', '*.summary', 'length(@)']) {
      expect(documentPathProblems(path, roots)[0], path).toMatch(
        /reads the document itself|reads nothing/,
      );
    }
    expect(documentPathProblems("'literal'", roots)[0]).toMatch(/reads nothing from the document/);
    expect(documentPathProblems('result[', roots)[0]).toMatch(/is not a JMESPath expression/);
    expect(documentPathProblems('result.__proto__', roots)[0]).toMatch(/goes through __proto__/);
  });

  it('judges an absence on the document as the evaluation will', () => {
    const gate = '6b0e2f1e-3d4a-4c4e-9a8b-0d2c4e6f8a1b';
    const never: Predicate = { path: evalCallCountPath(gate, 'hosts.restart'), op: 'eq', value: 0 };
    const call = { gatekeeperId: gate, operation: 'hosts.restart' };
    expect(evaluatePredicate(never, { result: {}, calls: [] }).outcome).toBe('satisfied');
    expect(evaluatePredicate(never, { result: {}, calls: [call] }).outcome).toBe('unsatisfied');
    expect(
      evaluatePredicate(never, { result: {}, calls: [{ ...call, gatekeeperId: 'other' }] }).outcome,
    ).toBe('satisfied');
  });
});

describe('paths of a reading-compare check (OC-1)', () => {
  it('takes a count, a name list and a filter of what the source holds', () => {
    for (const path of [
      'length(containers)',
      "containers[?state != 'running'].name",
      "length(containers[?state == 'exited'])",
      'sort(containers[].name)',
      'info.version',
      'containers[0].name || host.name',
    ]) {
      expect(comparePathProblems(path, 'answer'), path).toEqual([]);
      expect(comparePathProblems(path, 'output'), path).toEqual([]);
    }
  });

  it.each([
    ['@', /reads the answer as a whole/],
    ['length(@)', /reads the answer as a whole/],
    ['keys(@)', /reads the answer as a whole/],
    ['[0].name', null],
    ['*', /reads the answer as a whole/],
    ['`12`', /reads nothing from the answer/],
    ['containers[', /is not a JMESPath expression/],
    ['containers && `12`', /every branch of \|\| and && must read a named field/],
    ['containers | `12`', /selects a value of no result/],
    ['length(containers || `[]`)', /every branch/],
    ['containers[].{n: name}', /makes an object/],
    ['merge(a, b).x', /makes an object/],
    ['a.__proto__.b', /goes through __proto__/],
    ['message', /selects a value of .*"message"/],
    // False on an answer that says nothing, as a report of false would be: take the value itself.
    ["state == 'running'", /selects a value of no result/],
  ] as const)('%s as the answer’s path', (path, refused) => {
    const problems = comparePathProblems(path, 'answer');
    if (refused === null) expect(problems).toEqual([]);
    else expect(problems.join('; ')).toMatch(refused);
  });

  it('an output is not tried on refusals: a field named message is a fair one to report', () => {
    expect(comparePathProblems('message', 'output')).toEqual([]);
    expect(comparePathProblems('length(@)', 'output')[0]).toMatch(/reads the output as a whole/);
  });

  it('refuses a field named for a credential, filtered on, compared or taken', () => {
    for (const path of [
      "users[?password == 'x'].name",
      'length(users[?apiKey])',
      'auth.token',
      'contains(users[].secret, `1`)',
    ]) {
      expect(comparePathProblems(path, 'answer').join(), path).toMatch(/named for a credential/);
    }
  });

  it('spends what its probes take from the plan’s budget', () => {
    const budget: PredicateLintBudget = { remaining: 300 };
    expect(comparePathProblems('length(containers)', 'answer', budget)).toEqual([]);
    expect(budget.remaining).toBe(300 - 'length(containers)'.length * 8);
    expect(comparePathProblems('length(containers)', 'answer', budget)).toEqual([]);
    expect(comparePathProblems('length(containers)', 'answer', budget)[0]).toMatch(
      /the plan's checks together/,
    );
  });

  it('says what a path always selects, one value or a list, and nothing when the data decides', () => {
    for (const path of ['length(a)', "a == 'x'", '!a', 'a | length(@)', "join(',', a)"]) {
      expect(pathSelects(path), path).toBe('one');
    }
    for (const path of [
      'a[]',
      'a[].b',
      'a[?b]',
      'a[*].b',
      'a.*',
      'sort(a)',
      '[a, b]',
      'a | keys(@)',
    ])
      expect(pathSelects(path), path).toBe('list');
    for (const path of ['a', 'a.b', 'a[0]', 'a || b', 'sort(a)[0]', 'max_by(a, &b).c'])
      expect(pathSelects(path), path).toBeNull();
  });

  it('pathSchemaTypes: what a plain path’s schema says, as far as it says', () => {
    const schema = {
      type: 'object',
      properties: {
        total: { type: 'integer' },
        names: { type: 'array', items: { type: 'string' } },
        state: { type: ['string', 'null'] },
        open: {},
      },
    } as const;
    expect(pathSchemaTypes('total', schema)).toEqual(['integer']);
    expect(pathSchemaTypes('names', schema)).toEqual(['array']);
    expect(pathSchemaTypes('names[0]', schema)).toEqual(['string']);
    expect(pathSchemaTypes('state', schema)).toEqual(['string', 'null']);
    for (const path of ['open', 'open.x', 'missing', 'length(names)', 'names[]']) {
      expect(pathSchemaTypes(path, schema), path).toBeNull();
    }
  });

  it('pathLiterals: every literal of a path; none of one that does not compile', () => {
    expect(pathLiterals("a[?b == 'x' && c > `3`].d")).toEqual(['x', 3]);
    expect(pathLiterals('a[')).toEqual([]);
  });

  describe('a field that is never there (I-OC10)', () => {
    const answer = {
      containers: [
        { name: 'web', state: 'running', labels: { tier: 'front' } },
        { name: 'db', state: 'exited' },
      ],
      images: [],
      total: 2,
    };
    it.each([
      // The three the kernel seat measured: each passes the probes and selects nothing, or 0.
      ["containers[?status == 'exited'].name", true],
      ["length(containers[?status == 'exited'])", true],
      ['containers[].Name', true],
      ["containers[?state == 'paused'].Name", true],
      ['contaners[].name', true],
      ['totals', true],
      ["containers[?state == 'exited'].name", false],
      ["containers[?state == 'paused'].name", false],
      ['length(containers)', false],
      // No object there to lack it, and one object of several that has it.
      ['images[].tag', false],
      ['containers[].labels.tier', false],
      ['containers[].labels.zone', true],
      ['sort_by(containers, &name)[0].state', false],
      ['sort_by(containers, &created)[0].state', true],
      ['containers[*].name | [0]', false],
      ['total', false],
      // Every object answers to it, and none has it.
      ['containers[].toString', true],
    ])('%s → %s', (path, never) => {
      expect(readsFieldNeverThere(answer, path)).toBe(never);
    });
    // What a projection, a filter, a slice or a function made is a list of its own (the kernel
    // seat's cases on #2043): its items are where the next part reads, not theirs.
    it.each([
      "containers[?state == 'exited'][].$",
      'containers[*][].$',
      'containers[:5][].$',
      'containers[][].$',
      "(containers[?state == 'exited'])[0].$",
      "containers[?state == 'exited'] | [].$",
      "length(containers[?state == 'exited'][].$)",
      'sort_by(containers, &state)[].$',
      'reverse(containers)[].$',
      'values(byName)[].$',
      'byName.*.$',
      'map(&$, containers[:5])',
      'map(&@, containers)[].$',
      '(byName.*)[0].$',
      '[containers[0], images[0]][0].$',
      '(images || containers)[].$',
      'max_by(containers, &state).$',
      'to_array(containers)[].$',
      'not_null(containers, images)[].$',
      '[containers, images][].$',
      'groups[*][*].$',
      "length((containers[:5])[?$ == 'web'])",
    ])('%s: a name that is there, and one that is not', (path) => {
      const more = {
        ...answer,
        byName: { web: answer.containers[0] },
        groups: [answer.containers, []],
      };
      expect(readsFieldNeverThere(more, path.replaceAll('$', 'name'))).toBe(false);
      expect(readsFieldNeverThere(more, path.replaceAll('$', 'Name'))).toBe(true);
      // Nothing there to read a name of.
      for (const none of [[], null]) {
        const bare = { containers: none, images: none, byName: none && {}, groups: none };
        expect(readsFieldNeverThere(bare, path.replaceAll('$', 'Name'))).toBe(false);
      }
    });
    it.each([
      // A filter on what a projection hands on goes over each item, and none is a list.
      "containers[?state == 'exited'][?name == 'db'].name",
      // A name, an item or a value read of something that holds none.
      "containers[?state.Status == 'exited'].name",
      "containers[?name[0] == 'db'].name",
      "containers[?(state.*)[0] == 'exited'].name",
    ])('%s finds nothing ever', (path) => {
      expect(selectPath(answer, path)).toEqual({ found: true, value: [] });
      expect(readsFieldNeverThere(answer, path)).toBe(true);
    });
    it('a path comparePathProblems refuses for what it makes, or how much, is not told apart', () => {
      for (const path of ['containers[0].{n: name}.n', `containers${' | [@, @]'.repeat(9)}`]) {
        expect(comparePathProblems(path, 'answer'), path).not.toEqual([]);
        expect(readsFieldNeverThere(answer, path), path).toBe(true);
      }
    });
    it('a list at the top, and nothing at all', () => {
      expect(readsFieldNeverThere([{ a: 1 }], '[].a')).toBe(false);
      expect(readsFieldNeverThere([{ a: 1 }], '[].b')).toBe(true);
      expect(readsFieldNeverThere(null, 'a')).toBe(false);
    });
  });
});
