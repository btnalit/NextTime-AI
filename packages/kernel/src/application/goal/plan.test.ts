import { randomUUID } from 'node:crypto';
import {
  GOAL_ACCEPTANCE_CHECK_KIND_VALUES,
  type GoalPlan,
  type PlanStep,
  type ProcedureStep,
  type WorkerPlanStep,
  isWorkerPlanStep,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  RedactedTextSubmittedError,
  TextCarriesCredentialsError,
} from '../../governance/redaction/index.js';
import {
  GoalPlanValidationError,
  IMPLICIT_CONFIRM_KEY,
  MAX_ACCEPTANCE_PROMPT_CHARS,
  MAX_PLAN_ACCEPTANCE_CHECKS,
  MAX_PLAN_BYTES,
  MAX_PLAN_STEPS,
  MAX_STEP_ACCEPTANCE_CHECKS,
  MAX_STEP_ATTEMPTS,
  nestedProblem,
  newOperationStepProblems,
  parsePlan,
  planAsRead,
  planHints,
  planShape,
  planStep,
  procedureParametersAsRead,
  procedureStepsAsRead,
  refusePlanCredentials,
  reviewRevisedPlan,
  roundAcceptance,
  samePlanEntry,
  storedStepKind,
} from './plan.js';

/** application/goal/plan (S11 GO2): the plan checks that need no database. `validatePlan`'s
 *  WorkerDefinition and Operation lookups are covered by `advancer.integration.test.ts`. */

const worker = { definitionId: randomUUID(), version: 1 };
const step = (key: string, extra: Record<string, unknown> = {}) => ({ key, worker, ...extra });

const workerSteps = (plan: Pick<GoalPlan, 'steps'>) => plan.steps.filter(isWorkerPlanStep);

function problemsOf(plan: unknown): readonly string[] {
  try {
    parsePlan(plan);
  } catch (err) {
    expect(err).toBeInstanceOf(GoalPlanValidationError);
    return (err as GoalPlanValidationError).problems;
  }
  throw new Error('expected the plan to be refused');
}

describe('parsePlan', () => {
  it('accepts a plan with dependencies and an attempt limit', () => {
    const plan = parsePlan({
      steps: [
        step('a', { input: { anything: [1, 2] } }),
        step('b'),
        step('c', { dependsOn: ['a', 'b'], maxAttempts: MAX_STEP_ATTEMPTS }),
      ],
    });
    expect(plan.steps.map((entry) => entry.key)).toEqual(['a', 'b', 'c']);
  });

  // Legacy 981: a step's Worker has no invoke_worker / find_workers, so `nested: true` would
  // start a Worker that cannot do what it was asked. The plan is refused, naming the step.
  it('refuses a nested step and says why, but takes nested: false as written', () => {
    expect(problemsOf({ steps: [step('a'), step('c', { nested: true })] })).toEqual([
      nestedProblem('c'),
    ]);
    expect(nestedProblem('c')).toContain('step "c"');
    expect(nestedProblem('c')).toContain('invoke_worker');
    const plan = parsePlan({ steps: [step('a', { nested: false })] });
    expect(workerSteps(plan)[0]?.nested).toBe(false);
  });

  // GO19 (design §12): what it returns is what a revision stores, and a stored Worker step says no
  // kind — `revise_goal` takes none back, and the version before GO19 cannot read it.
  it('gives a Worker step that says its kind back without it', () => {
    const plan = parsePlan({ steps: [step('a', { kind: 'worker', maxAttempts: 2 }), step('b')] });
    expect(plan.steps).toStrictEqual([step('a', { maxAttempts: 2 }), step('b')]);
  });

  it('refuses unknown fields rather than ignoring them', () => {
    expect(problemsOf({ steps: [step('a', { verify: 'always' })] })).toHaveLength(1);
    expect(problemsOf({ steps: [step('a')], outputs: {} })).toHaveLength(1);
    expect(problemsOf({ steps: [{ key: 'a', worker: { ...worker, pinned: true } }] })).toHaveLength(
      1,
    );
  });

  it('refuses an empty plan, too many steps, a bad key, a bad attempt limit', () => {
    expect(problemsOf({ steps: [] })).toHaveLength(1);
    expect(
      problemsOf({
        steps: Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, index) => step(`s${index}`)),
      }),
    ).toHaveLength(1);
    expect(problemsOf({ steps: [step('-leading-dash')] })).toHaveLength(1);
    expect(problemsOf({ steps: [step('a b')] })).toHaveLength(1);
    expect(problemsOf({ steps: [step('a', { maxAttempts: 0 })] })).toHaveLength(1);
    expect(problemsOf({ steps: [step('a', { maxAttempts: MAX_STEP_ATTEMPTS + 1 })] })).toHaveLength(
      1,
    );
    expect(
      problemsOf({ steps: [{ key: 'a', worker: { definitionId: 'x', version: 1 } }] }),
    ).toHaveLength(1);
    expect(problemsOf(null)).toHaveLength(1);
  });

  it('names every graph problem at once: duplicates, self- and unknown dependencies', () => {
    const problems = problemsOf({
      steps: [
        step('a'),
        step('a'),
        step('b', { dependsOn: ['b'] }),
        step('c', { dependsOn: ['x'] }),
      ],
    });
    expect(problems).toEqual([
      'step "a": the key appears more than once',
      'step "b": depends on itself',
      'step "c": depends on "x", which is not in the plan',
    ]);
  });

  it('finds a cycle and names it along its path', () => {
    expect(
      problemsOf({
        steps: [
          step('a', { dependsOn: ['c'] }),
          step('b', { dependsOn: ['a'] }),
          step('c', { dependsOn: ['b'] }),
          step('d'),
        ],
      }),
    ).toEqual(['step "a": the dependencies form a cycle: a -> c -> b -> a']);
    // A diamond is not a cycle.
    expect(() =>
      parsePlan({
        steps: [
          step('a'),
          step('b', { dependsOn: ['a'] }),
          step('c', { dependsOn: ['a'] }),
          step('d', { dependsOn: ['b', 'c'] }),
        ],
      }),
    ).not.toThrow();
  });

  it('refuses a plan larger than the confirmation card can show', () => {
    const big = 'x'.repeat(MAX_PLAN_BYTES);
    expect(problemsOf({ steps: [step('a', { input: big })] })).toEqual([
      `the plan is larger than ${MAX_PLAN_BYTES} bytes`,
    ]);
  });
});

describe('a plan with steps that are not a Worker’s (GO19)', () => {
  const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
  const gatekeeperId = randomUUID();
  const go = {
    key: 'go',
    kind: 'approval',
    prompt: `Go on? The old one was Bearer ${FAKE}`,
    approver: { kind: 'requester' },
    dependsOn: ['a'],
  };
  const act = {
    key: 'act',
    kind: 'operation',
    operation: { gatekeeperId, name: 'cert.replace' },
    params: { host: 'web-1', password: 'plain' },
    dependsOn: ['go'],
  };
  const stored = { steps: [step('a'), go, act] };

  it('refuses a question with a credential in it', () => {
    expect(problemsOf(stored)).toEqual([
      'step "go": the prompt looks like it carries a credential (1 suspected) — a plan does not carry credentials',
    ]);
  });

  describe('an operation step (GO19b)', () => {
    const outputSchema = {
      type: 'object',
      properties: { serial: { type: 'string' } },
      required: ['serial'],
      additionalProperties: false,
    };
    const issue = step('issue', { outputSchema });
    const observe = (extra: object = {}) => ({
      gatekeeperId,
      operation: 'cert.get',
      params: { host: 'web-1' },
      ...extra,
    });
    const expect_ = { path: 'data.serial', op: 'eq', value: 'new' };
    const op = (extra: Record<string, unknown> = {}) => ({
      key: 'act',
      kind: 'operation',
      operation: { gatekeeperId, name: 'cert.replace', digest: 'sha256:one' },
      params: { host: 'web-1' },
      dependsOn: ['issue'],
      ...extra,
    });

    it('is taken as it is, in its place, with what a Worker step may say of its bindings, checks and attempts', () => {
      const act = op({
        bindings: [{ from: 'issue', path: 'serial', to: 'serial' }],
        maxAttempts: 2,
        reconcile: { check: observe({ expect: expect_ }) },
        acceptance: [
          { kind: 'observe_predicate', key: 'served', check: observe({ expect: expect_ }) },
        ],
      });
      const after = step('after', { dependsOn: ['act'] });
      expect(parsePlan({ steps: [issue, act, after] }).steps).toEqual([issue, act, after]);
    });

    it.each([
      [
        'a binding from a step that declares no output',
        [step('issue'), op({ bindings: [{ from: 'issue', path: 'serial', to: 'serial' }] })],
        'step "act": bindings[0]: step "issue" declares no outputSchema — a binding takes only from a declared output',
      ],
      [
        'a binding where the params have a value already',
        [issue, op({ bindings: [{ from: 'issue', path: 'serial', to: 'host' }] })],
        'step "act": bindings[0]: the params already have a value at "host" — take it out of the params, or bind another field',
      ],
      [
        'a binding of a field the upstream closes off',
        [issue, op({ bindings: [{ from: 'issue', path: 'nothing', to: 'serial' }] })],
        /^step "act": bindings\[0\]: .* of step "issue"$/,
      ],
      [
        'a binding from an operation step: it hands nothing on',
        [
          issue,
          op(),
          step('b', {
            dependsOn: ['act'],
            bindings: [{ from: 'act', path: 'serial', to: 'serial' }],
          }),
        ],
        'step "b": bindings[0]: step "act" declares no outputSchema — a binding takes only from a declared output',
      ],
      [
        'its files: it has none',
        [issue, op(), step('b', { dependsOn: ['act'], filesFrom: ['act'] })],
        'step "b": filesFrom[0]: names step "act", an operation step — it has no files',
      ],
      [
        'a reconcile check that would pass without showing anything',
        [
          issue,
          op({
            reconcile: {
              check: observe({
                expect: { path: 'data.serial', op: 'eq', value: `Bearer ${FAKE}` },
              }),
            },
          }),
        ],
        /^step "act": reconcile: a value compared at path "data.serial" looks like a credential/,
      ],
      [
        'an absence reconcile check no baseline is taken for',
        [issue, op({ reconcile: { check: observe() } })],
        /^step "act": reconcile: an absence check shows the action took effect only if/,
      ],
      [
        'two acceptance checks under one key',
        [
          issue,
          op({
            acceptance: [1, 2].map(() => ({
              kind: 'observe_predicate',
              key: 'served',
              check: observe({ expect: expect_ }),
            })),
          }),
        ],
        'step "act": acceptance[1] "served": the key appears more than once',
      ],
    ])('refuses %s', (_name, steps, problem) => {
      expect(problemsOf({ steps })).toEqual([
        typeof problem === 'string' ? problem : expect.stringMatching(problem),
      ]);
    });

    it('may rest its absence reconcile check on an observe_absent check of its own or of the goal', () => {
      const absent = { kind: 'observe_absent', key: 'gone', check: observe() };
      const reconcile = { check: observe() };
      for (const plan of [
        { steps: [issue, op({ reconcile, acceptance: [absent] })] },
        { steps: [issue, op({ reconcile })], acceptance: [absent] },
      ]) {
        expect(() => parsePlan(plan)).not.toThrow();
      }
    });

    it('is nothing a review can score', () => {
      expect(
        problemsOf({
          steps: [issue, op()],
          acceptance: [
            {
              kind: 'review',
              key: 'good',
              subjects: ['act'],
              criteria: [{ key: 'c', description: 'It is good.', weight: 1 }],
              passAt: 75,
            },
            { kind: 'requester_confirm', key: 'ok', prompt: 'Ok?' },
          ],
        }),
      ).toEqual([
        'acceptance[0] "good": reviews step "act", an operation step — it produces nothing to review',
      ]);
    });

    it('a planner keeps one or takes it out, and adds or changes none', () => {
      const base = parsePlan({ steps: [issue, op()] });
      const refusedFor = (...steps: unknown[]) =>
        newOperationStepProblems(base, parsePlan({ steps }));
      expect(refusedFor(issue, op(), step('after', { dependsOn: ['act'] }))).toEqual([]);
      expect(refusedFor(issue)).toEqual([]);
      const problem = (key: string) =>
        `step "${key}": a planner adds or changes no operation step — keep the one of the plan in force as it is, take it out, or do the work in a Worker's step`;
      for (const change of [
        { params: { host: 'web-2' } },
        { operation: { gatekeeperId, name: 'cert.replace' } },
        { dependsOn: [] },
        { maxAttempts: 2 },
      ]) {
        expect(refusedFor(issue, op(change)), JSON.stringify(change)).toEqual([problem('act')]);
      }
      expect(refusedFor(issue, op(), op({ key: 'more' }))).toEqual([problem('more')]);
      // One in the place of a step of another kind is a new one.
      expect(refusedFor(op({ key: 'issue', dependsOn: [] }))).toEqual([problem('issue')]);
    });
  });

  it('takes an approval step as it is, in its place, and a worker step without its kind (GO19a)', () => {
    const ask = { ...go, prompt: 'Go on?' };
    expect(
      parsePlan({
        steps: [{ ...step('a'), kind: 'worker' }, ask, step('b', { dependsOn: ['go'] })],
      }).steps,
    ).toEqual([step('a'), ask, step('b', { dependsOn: ['go'] })]);
  });

  it('refuses taking anything from an approval step: a binding, files, a review (GO19a)', () => {
    const ask = { ...go, prompt: 'Go on?' };
    const problems = problemsOf({
      steps: [
        step('a'),
        ask,
        step('b', {
          dependsOn: ['go'],
          filesFrom: ['go'],
          bindings: [{ from: 'go', path: 'answer', to: 'answer' }],
        }),
      ],
      acceptance: [
        {
          kind: 'review',
          key: 'good',
          subjects: ['go'],
          criteria: [{ key: 'c', description: 'It is good.', weight: 1 }],
          passAt: 75,
        },
        { kind: 'requester_confirm', key: 'ok', prompt: 'Ok?' },
      ],
    });
    expect(problems).toEqual([
      expect.stringMatching(/^step "b": bindings.*"go"/),
      expect.stringMatching(/names step "go", an approval step — it has no files$/),
      expect.stringMatching(/reviews step "go", an approval step — it produces nothing to review$/),
    ]);
  });

  it('a revision keeps an approval step as it is stored, changes it, adds one or takes it out (GO19a)', () => {
    const family = 'Family \u{1F468}\u200D\u{1F469}?';
    const had = { steps: [step('a'), { ...go, prompt: family }, step('b', { dependsOn: ['go'] })] };
    const goal = planShape(had);
    const read = planAsRead(goal);
    const [a, shown, b] = read.steps as [PlanStep, PlanStep, PlanStep];
    const revise = (...steps: unknown[]) => reviewRevisedPlan(planShape({ steps }), goal).steps;
    expect(revise(a, shown, b)).toEqual(goal.steps);
    expect(revise(a, step('b'))).toEqual([step('a'), step('b')]);

    // One changed anywhere is as it was sent: nothing of what is stored comes back with it.
    const more = { ...go, key: 'more', prompt: 'Sure?' };
    expect(revise(a, shown, b, more).at(-1)).toEqual(more);
    for (const change of [
      { prompt: 'Say yes.' },
      { approver: { kind: 'gate', gatekeeperId, requesterMayDecide: true } },
      { timeoutSeconds: 3600 },
      { dependsOn: [] },
    ]) {
      const sent = { ...shown, ...change };
      expect(revise(a, sent, b)[1], JSON.stringify(change)).toEqual(sent);
    }
  });

  it('a revision writes no credential into a question, nor the mark of one it read (GO19a)', () => {
    const goal = planShape({ steps: [step('a'), go] });
    const [a, shown] = planAsRead(goal).steps as [PlanStep, PlanStep];
    // As read, it stays what is stored; changed beside it, the mark is refused where it stands.
    expect(reviewRevisedPlan(planShape({ steps: [a, shown] }), goal).steps[1]).toEqual(go);
    const revise = (change: object) => () =>
      reviewRevisedPlan(planShape({ steps: [a, { ...shown, ...change }] }), goal);
    expect(revise({ timeoutSeconds: 3600 })).toThrow(/redacted/);
    expect(revise({ prompt: `Use Bearer ${FAKE}?` })).toThrow(/credential/);
  });

  it('still finds another kind’s own problems first: the shape it is stored in is known', () => {
    expect(problemsOf({ steps: [{ ...go, worker }] }).join()).toMatch(/worker/);
  });

  it('reads it masked, and one of its entries as it is', () => {
    expect(planAsRead(planShape(stored)).steps).toEqual([
      step('a'),
      { ...go, prompt: 'Go on? The old one was Bearer [redacted]' },
      { ...act, params: { host: 'web-1', password: '[redacted]' } },
    ]);
    expect(planStep(stored, 'act')).toEqual(act);
    expect(storedStepKind(stored, 'a')).toBe('worker');
    expect(storedStepKind(stored, 'go')).toBe('approval');
  });
});

describe('a plan whose worker step compares readings (OC-1)', () => {
  const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
  const gatekeeperId = randomUUID();
  const predicate = {
    kind: 'observe_predicate',
    key: 'up',
    check: {
      gatekeeperId,
      operation: 'svc.status',
      expect: { path: 'state', op: 'eq', value: 'running' },
    },
  };
  const compare = (key: string, params: object = { host: 'web-1' }) => ({
    kind: 'observe_compare',
    key,
    reading: { path: 'services[].name' },
    observe: { gatekeeperId, operation: 'svc.list', params, path: 'items[].name' },
    relation: 'same_set',
  });
  const outputSchema = {
    type: 'object',
    properties: {
      services: {
        type: 'array',
        items: { type: 'object', properties: { name: { type: 'string' } } },
      },
      state: { type: 'string' },
      count: { type: 'integer' },
      up: { type: 'boolean' },
      names: { type: 'array', items: { type: 'string' } },
      flags: { type: 'array', items: { type: 'boolean' } },
      host: {
        type: 'object',
        properties: { name: { type: 'string' } },
        additionalProperties: false,
      },
      open: {},
    },
  };
  const one = { relation: 'equals', reading: { path: 'state' } };
  /** The plan's problems when its one check says `change` of {@link compare}'s. */
  const saidOf = (change: Record<string, unknown>, extra: object = { outputSchema }) => {
    const plan = {
      steps: [step('a', { acceptance: [{ ...compare('one'), ...change }], ...extra })],
    };
    try {
      parsePlan(plan);
      return [];
    } catch {
      return problemsOf(plan).map((problem) =>
        problem.replace('step "a": acceptance[0] "one": ', ''),
      );
    }
  };
  const observing = (path: string) => ({ gatekeeperId, operation: 'svc.list', path });

  it('takes it beside the others, as written: a list held to a list, one value to one', () => {
    const plan = {
      steps: [
        step('a', {
          outputSchema,
          acceptance: [
            compare('one'),
            predicate,
            { ...compare('two'), ...one, observe: observing('items[0].state') },
          ],
        }),
        step('b'),
      ],
    };
    expect(parsePlan(plan).steps).toEqual(plan.steps);
  });

  it('counts its key among the step’s: two of one name are said', () => {
    const plan = { steps: [step('a', { outputSchema, acceptance: [compare('up'), predicate] })] };
    expect(problemsOf(plan)).toEqual([
      'step "a": acceptance[1] "up": the key appears more than once',
    ]);
  });

  it('wants a declared output to read', () => {
    expect(saidOf({}, {})).toEqual([
      'the step declares no outputSchema — a reading is taken only from a declared output',
    ]);
  });

  it.each([
    ['missing', /starts at "missing", which the outputSchema does not declare at its top level/],
    ['state.name', /^reading: .*state/],
    ['host.nope', /^reading: .*nope/],
  ])('reads only what the output is declared to hold: %s', (path, said) => {
    const problems = saidOf({ ...one, reading: { path }, observe: observing('items[0].state') });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(said);
  });

  it.each([
    // What the schema says the reading is.
    ['equals', 'names', 'items[0].state', 'reading'],
    ['equals', 'host', 'items[0].state', 'reading'],
    ['same_set', 'state', 'items[].name', 'reading'],
    ['same_set', 'flags', 'items[].name', 'reading'],
    // What a path says of itself.
    ['equals', 'open[]', 'items[0].state', 'reading'],
    ['equals', 'state', 'items[].name', 'observe'],
    ['same_set', 'names', 'length(items)', 'observe'],
  ])('%s takes neither %s nor %s: the %s is not what it holds', (relation, path, seen, side) => {
    const problems = saidOf({ relation, reading: { path }, observe: observing(seen) });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      relation === 'equals'
        ? new RegExp(`^${side}: path .* does not select one value — "equals"`)
        : new RegExp(`^${side}: path .* does not select a list of texts or numbers — "same_set"`),
    );
  });

  it.each([
    ['equals', 'count', 'length(items)'],
    ['equals', 'up', 'items[0].up'],
    ['equals', 'open.any', 'state'],
    ['same_set', 'open', 'names'],
    ['same_set', 'names', 'items[].name'],
  ])('%s takes %s and %s', (relation, path, seen) => {
    expect(saidOf({ relation, reading: { path }, observe: observing(seen) })).toEqual([]);
  });

  it.each([
    // I-OC10: agrees on two answers that hold nothing.
    ['length(@)', /as a whole/],
    ['services[', /./],
    // I-OC5: a secret's place is always the mark.
    ['db.password', /named for a credential/],
    [`services[?name == 'Bearer ${FAKE}'].name`, /looks like a credential \(1 suspected\)/],
  ])('refuses a path no value may be taken by, on either side: %s', (path, said) => {
    const reading = saidOf({ ...one, reading: { path }, observe: observing('state') });
    const observed = saidOf({ ...one, observe: observing(path) });
    expect(reading.join()).toMatch(new RegExp(`^reading: .*${said.source}`));
    expect(observed.join()).toMatch(new RegExp(`^observe: .*${said.source}`));
  });

  it('each of its two paths spends from the budget the plan’s predicates share', () => {
    // The plan's predicates leave little of it, and a long path asks for more than a short one.
    const wide = {
      all: Array.from({ length: 16 }, (_, at) => ({
        path: `result.field${at}`,
        op: 'eq',
        value: at,
      })),
    };
    const reconcile = Array.from({ length: 8 }, (_, n) => ({
      action: { gatekeeperId, operation: 'svc.restart', params: { n } },
      check: { gatekeeperId, operation: 'svc.status', expect: wide },
    }));
    const long = `items[?name != '${'web '.repeat(90)}'].name`;
    const comparing = Array.from({ length: 8 }, (_, at) => compare(`c${at}`));
    const problems = (filled: number, change: object) => {
      const acceptance = comparing.map((check) => ({ ...check, ...change }));
      const steps = [
        ...Array.from({ length: filled }, (_, at) => step(`r${at}`, { reconcile })),
        ...Array.from({ length: 20 }, (_, at) => step(`c${at}`, { outputSchema, acceptance })),
      ];
      try {
        parsePlan({ steps });
        return [];
      } catch {
        return problemsOf({ steps }).filter((problem) => problem.includes('acceptance'));
      }
    };
    const spent = /the plan's checks together read too many places/;
    for (const [side, change] of [
      ['reading', { reading: { path: `services[?${long.slice(7)}` } }],
      ['observe', { observe: observing(long) }],
    ] as const) {
      expect(problems(0, change)).toEqual([]);
      const said = problems(3, change).filter((problem) => problem.includes(`${side}: `));
      expect(said.length).toBeGreaterThan(0);
      expect(said.join()).toMatch(spent);
    }
  });

  it('is never the goal’s own check (I-OC7)', () => {
    const plan = { steps: [step('a', { outputSchema })], acceptance: [compare('one')] };
    expect(problemsOf(plan).join()).toMatch(/acceptance/);
  });

  it('reads it with the call’s arguments masked, and one entry as it is stored', () => {
    const secret = compare('one', { host: 'web-1', password: 'plain', note: `Bearer ${FAKE}` });
    const stored = planShape({ steps: [step('a', { acceptance: [predicate, secret] })] });
    const read = {
      ...secret,
      observe: {
        ...secret.observe,
        params: { host: 'web-1', password: '[redacted]', note: 'Bearer [redacted]' },
      },
    };
    expect(planAsRead(stored).steps).toEqual([step('a', { acceptance: [predicate, read] })]);
    expect(planStep(stored, 'a')).toEqual(step('a', { acceptance: [predicate, secret] }));
    // The same step of a Procedure, which a later version may write.
    const template = (check: object) =>
      [{ kind: 'worker', ...worker, acceptance: [predicate, check] }] as ProcedureStep[];
    expect(procedureStepsAsRead(template(secret))).toEqual(template(read));
  });

  it('refuses a credential in it: the call’s arguments and each path, named in place', () => {
    const withSecrets = {
      ...compare('one', { password: 'plain' }),
      reading: { path: `services[?auth=='Bearer ${FAKE}'].name` },
    };
    let error: unknown;
    try {
      refusePlanCredentials(
        planShape({ steps: [step('a', { acceptance: [predicate, withSecrets] })] }),
      );
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(TextCarriesCredentialsError);
    const check = 'plan.steps.0.acceptance.1';
    expect((error as TextCarriesCredentialsError).details).toMatchObject({
      suspectedSecretPaths: [`${check}.observe.params.password`, `${check}.reading.path`],
    });
    expect(JSON.stringify(error)).not.toContain(FAKE);
  });

  it('is the same check only with the same content', () => {
    const plan = (check: object) => planShape({ steps: [step('a', { acceptance: [check] })] });
    const base = compare('one');
    expect(samePlanEntry(plan(base), plan(compare('one')), 'a')).toBe(true);
    for (const change of [
      { relation: 'equals' },
      { reading: { path: 'services' } },
      { observe: { ...base.observe, path: 'items' } },
    ]) {
      expect(samePlanEntry(plan(base), plan({ ...base, ...change }), 'a')).toBe(false);
    }
  });
});

describe('procedureStepsAsRead (legacy 1175)', () => {
  const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
  const gatekeeperId = randomUUID();
  const observation = {
    gatekeeperId,
    operation: 'svc.status',
    params: { name: 'web', token: 'plain' },
    expect: { path: 'state', op: 'eq', value: 'running' },
  };
  const shownObservation = { ...observation, params: { name: 'web', token: '[redacted]' } };
  const check = { kind: 'observe_predicate', key: 'up', check: observation };
  const shownCheck = { ...check, check: shownObservation };

  it('masks the call arguments of every kind of step, and any suspected credential in the rest', () => {
    const outputSchema = { type: 'object', properties: { token: { type: 'string' } } };
    const steps = [
      { kind: 'worker', ...worker, input: { password: 'plain', task: 'go' }, outputSchema },
      {
        kind: 'operation',
        gatekeeperId,
        operationName: 'cert.replace',
        description: `The old one was Bearer ${FAKE}`,
        params: { host: 'web-1', password: 'plain' },
        reconcile: { check: observation },
        acceptance: [check],
      },
      { kind: 'approval', description: `Go on? api_key=${FAKE}` },
      { kind: 'verify', description: 'It is up.', check },
      { kind: 'verify', description: 'The owner is happy.' },
    ] as ProcedureStep[];
    expect(procedureStepsAsRead(steps)).toEqual([
      // A schema declares the field, it does not fill it: shown as it is.
      { kind: 'worker', ...worker, input: { password: '[redacted]', task: 'go' }, outputSchema },
      {
        ...steps[1],
        description: 'The old one was Bearer [redacted]',
        params: { host: 'web-1', password: '[redacted]' },
        reconcile: { check: shownObservation },
        acceptance: [shownCheck],
      },
      { kind: 'approval', description: 'Go on? api_key=[redacted]' },
      { kind: 'verify', description: 'It is up.', check: shownCheck },
      steps[4],
    ]);
  });
});

describe('parsePlan — reconcile declarations (S11 GO3d)', () => {
  const gate = randomUUID();
  const declaration = (expect: unknown = { path: 'state', op: 'eq', value: 'running' }) => ({
    action: { gatekeeperId: gate, operation: 'svc.restart', params: { name: 'web', zone: 'a' } },
    check: { gatekeeperId: gate, operation: 'svc.status', params: { name: 'web' }, expect },
  });

  it('accepts declarations that name an action and a predicate over an observation', () => {
    const other = {
      ...declaration(),
      action: { gatekeeperId: gate, operation: 'svc.reload' },
    };
    const plan = parsePlan({ steps: [step('a', { reconcile: [declaration(), other] })] });
    expect(workerSteps(plan)[0]?.reconcile).toHaveLength(2);
  });

  it('refuses an empty list, unknown fields and the same action twice', () => {
    expect(problemsOf({ steps: [step('a', { reconcile: [] })] })).toHaveLength(1);
    expect(
      problemsOf({ steps: [step('a', { reconcile: [{ ...declaration(), mode: 'auto' }] })] }),
    ).toHaveLength(1);
    expect(
      problemsOf({
        steps: [
          step('a', {
            reconcile: [{ ...declaration(), check: { ...declaration().check, absent: true } }],
          }),
        ],
      }),
    ).toHaveLength(1);
    // The same identity, params in another order: one declaration per action.
    const reordered = {
      ...declaration(),
      action: { gatekeeperId: gate, operation: 'svc.restart', params: { zone: 'a', name: 'web' } },
    };
    expect(problemsOf({ steps: [step('a', { reconcile: [declaration(), reordered] })] })).toEqual([
      'step "a": reconcile[1]: declares the same action as reconcile[0]',
    ]);
  });

  it('refuses a predicate the lint refuses, naming the step and the declaration', () => {
    const [always] = problemsOf({
      steps: [step('a', { reconcile: [declaration({ not: { path: 'error', op: 'exists' } })] })],
    });
    expect(always).toMatch(/^step "a": reconcile\[0\]: the predicate holds on /);
    expect(
      problemsOf({
        steps: [step('a', { reconcile: [declaration({ path: '`1`', op: 'eq', value: 1 })] })],
      }),
    ).toEqual(['step "a": reconcile[0]: path "`1`" reads nothing from the observation\'s result']);
    // Review #493: the shape of the answer is not the effect.
    expect(
      problemsOf({
        steps: [
          step('a', { reconcile: [declaration({ path: 'length(keys(@))', op: 'gt', value: 1 })] }),
        ],
      }),
    ).toEqual([
      'step "a": reconcile[0]: path "length(keys(@))" reads the result as a whole (@, *, keys, values or a position) instead of a named field — it would hold on almost any answer',
    ]);
  });

  it('refuses a predicate whose literals carry a suspected credential — in a value, an object value or the path', () => {
    // Synthetic, Handle-shaped and vendor-shaped: what the credential review counts.
    const jwt = 'eyJhbGciOiJFZERTQSJ9.eyJ3cyI6IndzMSIsIm9ibyI6InAxIn0.c2lnbmF0dXJlLWJ5dGVzLWhlcmU';
    const vendor = `ghp_${'abcdefghij'.repeat(4)}`;
    const refused: [unknown, string][] = [
      [{ path: 'token', op: 'eq', value: jwt }, 'token'],
      [{ path: 'auth', op: 'eq', value: { password: 'hunter2-not-real' } }, 'auth'],
      [
        { path: `keys[?id=='${vendor}'] | [0].state`, op: 'eq', value: 'active' },
        `keys[?id=='${vendor}'] | [0].state`,
      ],
      [
        {
          all: [
            { path: 'state', op: 'eq', value: 'up' },
            { path: 'owner', op: 'contains', value: vendor },
          ],
        },
        'owner',
      ],
    ];
    for (const [expect_, path] of refused) {
      expect(
        problemsOf({ steps: [step('a', { reconcile: [declaration(expect_)] })] }),
        JSON.stringify(expect_),
      ).toEqual([
        `step "a": reconcile[0]: a value compared at path "${path}" looks like a credential (1 suspected) — the check judges the result with such values redacted, so it could never match; a plan does not carry credentials`,
      ]);
    }
    // Text that only mentions one is an ordinary value: a header's name, a count, a word.
    for (const expect_ of [
      { path: 'header', op: 'eq', value: 'Authorization' },
      { path: 'tokenCount', op: 'gte', value: 3 },
      { path: 'message', op: 'contains', value: 'rotated' },
    ]) {
      expect(() =>
        parsePlan({ steps: [step('a', { reconcile: [declaration(expect_)] })] }),
      ).not.toThrow();
    }
  });
});

describe('parsePlan — reconcile declarations with an absence call (S11 「门确认不存在」 reconcile)', () => {
  const gate = randomUUID();
  const action = { gatekeeperId: gate, operation: 'vm.delete', params: { name: 'old-web' } };
  const call = { gatekeeperId: gate, operation: 'vm.get', params: { name: 'old-web' } };
  const absent = (key: string, check: unknown = call) => ({ kind: 'observe_absent', key, check });
  const message =
    'step "a": reconcile[0]: an absence check shows the action took effect only if the platform saw the thing there before it — make the same call (Gatekeeper, Operation and params) in an observe_absent acceptance check of this step or of the goal: the platform looks with it before the step starts';

  it("accepts one whose call is an observe_absent check's — the step's own or the goal's", () => {
    const own = parsePlan({
      steps: [step('a', { reconcile: [{ action, check: call }], acceptance: [absent('gone')] })],
    });
    expect(workerSteps(own)[0]?.reconcile?.[0]?.check).toEqual(call);
    expect(() =>
      parsePlan({
        steps: [step('a', { reconcile: [{ action, check: call }] })],
        acceptance: [absent('gone')],
      }),
    ).not.toThrow();
  });

  it('refuses one with no such check, or whose check makes another call', () => {
    expect(problemsOf({ steps: [step('a', { reconcile: [{ action, check: call }] })] })).toEqual([
      message,
    ]);
    // Other params, another step's check, or an observation with a predicate: not the baseline.
    for (const plan of [
      {
        steps: [
          step('a', {
            reconcile: [{ action, check: call }],
            acceptance: [absent('gone', { ...call, params: { name: 'old-db' } })],
          }),
        ],
      },
      {
        steps: [
          step('a', { reconcile: [{ action, check: call }] }),
          step('b', { acceptance: [absent('gone')] }),
        ],
      },
      {
        steps: [
          step('a', {
            reconcile: [{ action, check: call }],
            acceptance: [
              {
                kind: 'observe_predicate',
                key: 'gone',
                check: { ...call, expect: { path: 'state', op: 'eq', value: 'deleted' } },
              },
            ],
          }),
        ],
      },
    ]) {
      expect(problemsOf(plan), JSON.stringify(plan)).toEqual([message]);
    }
  });
});

describe('parsePlan — reconcile declarations share one lint budget (S11 GO3d)', () => {
  it("refuses predicates past the plan's lint budget, though each alone would pass", () => {
    const gate = randomUUID();
    // Sixteen fields under one wrapper: well within one predicate's bound, a large share of a plan's.
    const wide = {
      all: Array.from({ length: 16 }, (_, i) => ({ path: `result.field${i}`, op: 'eq', value: i })),
    };
    const declarations = (from: number) =>
      Array.from({ length: 8 }, (_, i) => ({
        action: { gatekeeperId: gate, operation: 'svc.restart', params: { n: from + i } },
        check: { gatekeeperId: gate, operation: 'svc.status', expect: wide },
      }));
    expect(() => parsePlan({ steps: [step('a', { reconcile: declarations(0) })] })).not.toThrow();
    const problems = problemsOf({
      steps: [
        step('a', { reconcile: declarations(0) }),
        step('b', { reconcile: declarations(8) }),
        step('c', { reconcile: declarations(16) }),
        step('d', { reconcile: declarations(24) }),
      ],
    });
    expect(problems.length).toBeGreaterThan(0);
    for (const problem of problems) {
      expect(problem).toMatch(
        /^step "[cd]": reconcile\[\d\]: the plan's predicates together read too many places for the lint to check — test fewer fields$/,
      );
    }
  });
});

describe('parsePlan — acceptance checks (S11 GO4a)', () => {
  const gate = randomUUID();
  const observe = (
    key: string,
    expect: unknown = { path: 'state', op: 'eq', value: 'running' },
  ) => ({
    kind: 'observe_predicate',
    key,
    check: { gatekeeperId: gate, operation: 'svc.status', params: { name: 'web' }, expect },
  });
  const confirm = (key: string, prompt = 'Is the weekly report in the shared folder?') => ({
    kind: 'requester_confirm',
    key,
    prompt,
  });

  it('accepts observations and at most one confirmation, each under its own key', () => {
    const plan = parsePlan({
      steps: [step('a')],
      acceptance: [observe('up'), observe('healthy'), confirm('report')],
    });
    expect(plan.acceptance?.map((check) => [check.kind, check.key])).toEqual([
      ['observe_predicate', 'up'],
      ['observe_predicate', 'healthy'],
      ['requester_confirm', 'report'],
    ]);
  });

  it('refuses a prompt that looks like it carries a credential (review #493 on #680)', () => {
    // Synthetic, header- and vendor-shaped: what the credential review counts.
    const header = 'Did the call with Authorization: Bearer synthAbCdEf0123456789xyzQW work?';
    const vendor = `Is ghp_${'abcdefghij'.repeat(4)} rotated?`;
    for (const prompt of [header, vendor]) {
      expect(problemsOf({ steps: [step('a')], acceptance: [confirm('ok', prompt)] })).toEqual([
        'acceptance[0] "ok": the prompt looks like it carries a credential (1 suspected) — a plan does not carry credentials',
      ]);
    }
    // Words about credentials are not one.
    const plan = parsePlan({
      steps: [step('a')],
      acceptance: [confirm('ok', 'Was the API token rotated on schedule?')],
    });
    expect(plan.acceptance).toHaveLength(1);
  });

  it('refuses a key used twice, a second confirmation, an empty prompt, unknown fields and too many checks', () => {
    expect(problemsOf({ steps: [step('a')], acceptance: [observe('up'), confirm('up')] })).toEqual([
      'acceptance[1] "up": the key appears more than once',
    ]);
    expect(
      problemsOf({ steps: [step('a')], acceptance: [confirm('one'), confirm('two')] }),
    ).toEqual(['acceptance[1] "two": a plan asks the requester to confirm at most once']);
    expect(problemsOf({ steps: [step('a')], acceptance: [confirm('ok', '  ')] })).toHaveLength(1);
    expect(
      problemsOf({
        steps: [step('a')],
        acceptance: [confirm('ok', 'x'.repeat(MAX_ACCEPTANCE_PROMPT_CHARS + 1))],
      }),
    ).toHaveLength(1);
    expect(
      problemsOf({ steps: [step('a')], acceptance: [{ ...observe('up'), retries: 3 }] }),
    ).toHaveLength(1);
    expect(
      problemsOf({
        steps: [step('a')],
        acceptance: [{ ...confirm('ok'), check: observe('x').check }],
      }),
    ).toHaveLength(1);
    expect(
      problemsOf({ steps: [step('a')], acceptance: [{ kind: 'reviewer', key: 'r' }] }),
    ).toHaveLength(1);
    expect(
      problemsOf({
        steps: [step('a')],
        acceptance: Array.from({ length: MAX_PLAN_ACCEPTANCE_CHECKS + 1 }, (_, i) =>
          observe(`c${i}`),
        ),
      }),
    ).toHaveLength(1);
  });

  it('holds an observation’s predicate to the lint and the credential review a reconcile check is under', () => {
    const [always] = problemsOf({
      steps: [step('a')],
      acceptance: [observe('up', { not: { path: 'error', op: 'exists' } })],
    });
    expect(always).toMatch(/^acceptance\[0\] "up": the predicate holds on /);
    // Absence is never proof (GO3d's decision): "nothing is there" is refused here too.
    expect(
      problemsOf({
        steps: [step('a')],
        acceptance: [observe('gone', { path: 'length(items)', op: 'eq', value: 0 })],
      }),
    ).toHaveLength(1);
    const vendor = `ghp_${'abcdefghij'.repeat(4)}`;
    expect(
      problemsOf({
        steps: [step('a')],
        acceptance: [observe('up', { path: 'owner', op: 'eq', value: vendor })],
      }),
    ).toEqual([
      'acceptance[0] "up": a value compared at path "owner" looks like a credential (1 suspected) — the check judges the result with such values redacted, so it could never match; a plan does not carry credentials',
    ]);
  });

  it('a plan without an observation carries the requester_confirm_only hint; one with any carries none', () => {
    const confirmOnly = parsePlan({ steps: [step('a')], acceptance: [confirm('report')] });
    const hint = {
      code: 'requester_confirm_only',
      message: expect.stringContaining('only when the requester'),
    };
    expect(planHints(parsePlan({ steps: [step('a')] }), { acts: false })).toEqual([hint]);
    // RS2: nothing is looked at before a step of it acts, and the hint says so.
    expect(planHints(confirmOnly, { acts: true })).toEqual([{ ...hint, planActs: true }]);
    expect(
      planHints(parsePlan({ steps: [step('a')], acceptance: [observe('up')] }), { acts: true }),
    ).toEqual([]);
  });

  it('a plan that only looks names the checks that expect a change (RS2)', () => {
    const plan = parsePlan({
      steps: [step('a')],
      acceptance: [
        observe('up'),
        { ...observe('still'), intent: 'hold' },
        observe('new'),
        confirm('report'),
      ],
    });
    expect(planHints(plan, { acts: false })).toEqual([
      {
        code: 'acceptance_change_without_execution',
        checkKeys: ['up', 'new'],
        message: expect.stringContaining('acceptance check "up", acceptance check "new"'),
      },
    ]);
    expect(planHints(plan, { acts: true })).toEqual([]);
  });

  it('a review that leaves out a step its subject works from says which, whatever else the plan checks (legacy 1182)', () => {
    const outputSchema = { type: 'object', properties: { rows: { type: 'array' } } };
    const steps = [
      step('collect', { outputSchema }),
      step('files'),
      step('unused'),
      step('report', {
        dependsOn: ['collect', 'files', 'unused'],
        bindings: [{ to: 'rows', from: 'collect', path: 'rows' }],
        filesFrom: ['files'],
      }),
    ];
    const review = (key: string, subjects: string[]) => ({
      kind: 'review' as const,
      key,
      subjects,
      criteria: [{ key: 'complete', description: 'nothing collected is left out', weight: 1 }],
      passAt: 60,
    });
    const unseen = (acceptance: unknown[]) =>
      planHints(parsePlan({ steps, acceptance }), { acts: false })
        .filter((hint) => hint.code === 'review_input_unseen')
        .map((hint) => hint.stepKey);
    expect(unseen([review('r', ['report'])])).toEqual(['collect', 'files']);
    // What another review sees, this one does not.
    expect(unseen([review('r', ['report']), review('all', ['collect', 'files'])])).toEqual([
      'collect',
      'files',
    ]);
    expect(
      unseen([review('one', ['collect', 'report']), review('two', ['files', 'report'])]),
    ).toEqual(['collect', 'files']);
    expect(unseen([observe('up'), review('r', ['collect', 'report'])])).toEqual(['files']);
    expect(unseen([review('r', ['collect', 'files', 'report'])])).toEqual([]);
    expect(unseen([review('r', ['collect'])])).toEqual([]);
    expect(unseen([confirm('ok')])).toEqual([]);
  });

  it('a round checks the plan’s acceptance — or, without any, asks the requester to confirm the statement; an unreadable plan gives none', () => {
    expect(roundAcceptance({ steps: [step('a')] }, 'ship the report')).toEqual([
      { kind: 'requester_confirm', key: IMPLICIT_CONFIRM_KEY, prompt: 'ship the report' },
    ]);
    expect(
      roundAcceptance({ steps: [step('a')], acceptance: [observe('up')] }, 'ship the report'),
    ).toEqual([observe('up')]);
    expect(roundAcceptance({ steps: [] }, 'x')).toBeNull();
    expect(roundAcceptance(null, 'x')).toBeNull();
  });
});

describe('parsePlan — a step’s acceptance checks (S11 GO4b)', () => {
  const gate = randomUUID();
  const observe = (
    key: string,
    expect: unknown = { path: 'state', op: 'eq', value: 'running' },
  ) => ({
    kind: 'observe_predicate',
    key,
    check: { gatekeeperId: gate, operation: 'svc.status', params: { name: 'web' }, expect },
  });

  it('accepts observations under their own keys per step — the same key in another step or the goal’s is fine', () => {
    const plan = parsePlan({
      steps: [
        step('a', { acceptance: [observe('up'), observe('healthy')] }),
        step('b', { dependsOn: ['a'], acceptance: [observe('up')] }),
      ],
      acceptance: [observe('up')],
    });
    expect(workerSteps(plan).map((entry) => entry.acceptance?.map((check) => check.key))).toEqual([
      ['up', 'healthy'],
      ['up'],
    ]);
  });

  it('refuses a confirmation, a fact check carrying an observation, an empty list, a key used twice, unknown fields and too many checks', () => {
    // A step is checked by the platform alone: the requester confirms the goal, never a step.
    expect(
      problemsOf({
        steps: [
          step('a', { acceptance: [{ kind: 'requester_confirm', key: 'ok', prompt: 'ok?' }] }),
        ],
      }),
    ).toHaveLength(1);
    // A fact check names its Fact under `fact`, never an observation.
    expect(
      problemsOf({
        steps: [step('a', { acceptance: [{ ...observe('up'), kind: 'fact_predicate' }] })],
      }),
    ).toEqual([
      'steps.0.acceptance.0.fact: Invalid input: expected object, received undefined',
      'steps.0.acceptance.0: Unrecognized key: "check"',
    ]);
    expect(problemsOf({ steps: [step('a', { acceptance: [] })] })).toHaveLength(1);
    expect(
      problemsOf({ steps: [step('a', { acceptance: [observe('up'), observe('up')] })] }),
    ).toEqual(['step "a": acceptance[1] "up": the key appears more than once']);
    expect(
      problemsOf({ steps: [step('a', { acceptance: [{ ...observe('up'), retries: 3 }] })] }),
    ).toHaveLength(1);
    expect(
      problemsOf({
        steps: [
          step('a', {
            acceptance: Array.from({ length: MAX_STEP_ACCEPTANCE_CHECKS + 1 }, (_, i) =>
              observe(`c${i}`),
            ),
          }),
        ],
      }),
    ).toHaveLength(1);
  });

  it('holds a step’s predicate to the lint and the credential review the goal’s is under, naming the step', () => {
    const [always] = problemsOf({
      steps: [step('a', { acceptance: [observe('up', { not: { path: 'error', op: 'exists' } })] })],
    });
    expect(always).toMatch(/^step "a": acceptance\[0\] "up": the predicate holds on /);
    // Absence is never proof (GO3d's decision): "nothing is there" is refused here too.
    for (const absent of [
      { path: 'length(items)', op: 'eq', value: 0 },
      { path: 'found', op: 'eq', value: false },
    ]) {
      expect(
        problemsOf({ steps: [step('a', { acceptance: [observe('gone', absent)] })] }),
      ).toHaveLength(1);
    }
    const vendor = `ghp_${'abcdefghij'.repeat(4)}`;
    expect(
      problemsOf({
        steps: [
          step('a', { acceptance: [observe('up', { path: 'owner', op: 'eq', value: vendor })] }),
        ],
      }),
    ).toEqual([
      'step "a": acceptance[0] "up": a value compared at path "owner" looks like a credential (1 suspected) — the check judges the result with such values redacted, so it could never match; a plan does not carry credentials',
    ]);
  });
});

describe('parsePlan — acceptance checks on a Fact of the graph (S11 GO4c)', () => {
  const web = randomUUID();
  const fact = (key: string, extra: Record<string, unknown> = {}) => ({
    kind: 'fact_predicate',
    key,
    fact: {
      linkType: 'runs_on',
      source: { objectId: web },
      target: { objectType: 'Host', identity: { name: 'web-1' } },
      ...extra,
    },
  });

  it('accepts a Fact named by its Link type and its two ends, with or without a predicate, on the goal and on a step', () => {
    const plan = parsePlan({
      steps: [step('a', { acceptance: [fact('runs')] })],
      acceptance: [fact('runs', { expect: { path: 'port', op: 'eq', value: 443 } })],
    });
    expect(plan.acceptance).toEqual([
      fact('runs', { expect: { path: 'port', op: 'eq', value: 443 } }),
    ]);
    expect(workerSteps(plan)[0]?.acceptance).toEqual([fact('runs')]);
    // A Fact the platform judges is a check it makes: the goal is not achieved on a word alone.
    expect(
      planHints(parsePlan({ steps: [step('a')], acceptance: [fact('runs')] }), { acts: true }),
    ).toEqual([]);
    expect(
      roundAcceptance({ steps: [step('a')], acceptance: [fact('runs')] }, 'ship the report'),
    ).toEqual([fact('runs')]);
  });

  it('refuses a Fact without its Link type or an end, an end named both ways or by nothing, and unknown fields', () => {
    for (const refused of [
      { linkType: '' },
      { source: { objectId: 'web' } },
      { source: { objectId: web, objectType: 'Service', identity: { name: 'web' } } },
      { target: { objectType: 'Host', identity: {} } },
      { target: { objectType: 'Host' } },
      { mode: 'latest' },
    ]) {
      expect(
        problemsOf({ steps: [step('a')], acceptance: [fact('runs', refused)] }),
        JSON.stringify(refused),
      ).toHaveLength(1);
    }
    const { fact: _fact, ...noFact } = fact('runs');
    expect(problemsOf({ steps: [step('a')], acceptance: [noFact] })).toHaveLength(1);
  });

  it('holds a Fact’s predicate to the lint and the credential review, and its identities to the credential review, on the goal and on a step', () => {
    const [always] = problemsOf({
      steps: [step('a')],
      acceptance: [fact('runs', { expect: { not: { path: 'error', op: 'exists' } } })],
    });
    expect(always).toMatch(/^acceptance\[0\] "runs": the predicate holds on /);
    const vendor = `ghp_${'abcdefghij'.repeat(4)}`;
    expect(
      problemsOf({
        steps: [step('a')],
        acceptance: [fact('runs', { expect: { path: 'owner', op: 'eq', value: vendor } })],
      }),
    ).toEqual([
      'acceptance[0] "runs": a value compared at path "owner" looks like a credential (1 suspected) — the check judges the result with such values redacted, so it could never match; a plan does not carry credentials',
    ]);
    // Synthetic and vendor-shaped: what the credential review counts.
    expect(
      problemsOf({
        steps: [
          step('a', {
            acceptance: [
              fact('runs', {
                source: { objectType: 'Account', identity: { name: 'svc', apiKey: vendor } },
              }),
            ],
          }),
        ],
      }),
    ).toEqual([
      'step "a": acceptance[0] "runs": the source\'s identity looks like it carries a credential (1 suspected) — a plan does not carry credentials',
    ]);
    // A name that only mentions one is an ordinary identity.
    expect(() =>
      parsePlan({
        steps: [step('a')],
        acceptance: [
          fact('runs', { target: { objectType: 'Header', identity: { name: 'Authorization' } } }),
        ],
      }),
    ).not.toThrow();
  });
});

describe('parsePlan — absence is never proof, wherever a predicate sits (S11 GO3d, GO4c)', () => {
  const gate = randomUUID();
  const observation = (expect: unknown) => ({
    gatekeeperId: gate,
    operation: 'svc.status',
    expect,
  });
  const factOf = (expect: unknown) => ({
    linkType: 'runs_on',
    source: { objectId: randomUUID() },
    target: { objectId: randomUUID() },
    expect,
  });
  const checkOf: Record<string, (expect: unknown) => Record<string, unknown>> = {
    observe_predicate: (expect) => ({
      kind: 'observe_predicate',
      key: 'k',
      check: observation(expect),
    }),
    fact_predicate: (expect) => ({ kind: 'fact_predicate', key: 'k', fact: factOf(expect) }),
  };
  /** A plan with one predicate, for every place a plan carries one. */
  const PLACES: Record<string, (expect: unknown) => unknown> = {
    reconcile: (expect) => ({
      steps: [
        step('a', {
          reconcile: [
            {
              action: { gatekeeperId: gate, operation: 'svc.restart' },
              check: observation(expect),
            },
          ],
        }),
      ],
    }),
    ...Object.fromEntries(
      Object.entries(checkOf).flatMap(([kind, check]) => [
        [
          `goal ${kind}`,
          (expect: unknown) => ({ steps: [step('a')], acceptance: [check(expect)] }),
        ],
        [
          `step ${kind}`,
          (expect: unknown) => ({ steps: [step('a', { acceptance: [check(expect)] })] }),
        ],
      ]),
    ),
  };

  it('covers reconcile and every acceptance check kind that carries a predicate, on the goal and on a step', () => {
    // The requester's word carries none, nor does an absence check (S11 「门确认不存在」 B): the
    // gate's answer is the check, and its schema refuses a predicate (`predicate.test.ts`); nor
    // does a review (S11 GO18): the platform's arithmetic over a reviewer's scores is its verdict.
    // A reading-compare check (OC-1) holds two values to each other: its paths have rules of their
    // own (`comparePathProblems`).
    const without = ['requester_confirm', 'observe_absent', 'review', 'observe_compare'];
    const judged = GOAL_ACCEPTANCE_CHECK_KIND_VALUES.filter((kind) => !without.includes(kind));
    expect(Object.keys(PLACES).sort()).toEqual(
      ['reconcile', ...judged.flatMap((kind) => [`goal ${kind}`, `step ${kind}`])].sort(),
    );
  });

  it.each(Object.keys(PLACES))(
    '%s: refuses "nothing is there" — an empty list, a found flag false',
    (place) => {
      const plan = PLACES[place] as (expect: unknown) => unknown;
      for (const absent of [
        { path: 'length(items)', op: 'eq', value: 0 },
        { path: 'found', op: 'eq', value: false },
      ]) {
        expect(problemsOf(plan(absent)), JSON.stringify(absent)).toHaveLength(1);
      }
      expect(() => parsePlan(plan({ path: 'state', op: 'eq', value: 'running' }))).not.toThrow();
    },
  );
});

describe("parsePlan — the goal's deliverable (A3)", () => {
  const text = { type: 'string' };
  const report = (extra: Record<string, unknown> = {}) =>
    step('report', {
      outputSchema: { type: 'object', properties: { text }, required: ['text'], ...extra },
    });
  const named = (steps: readonly unknown[], field = 'text', of = 'report') => ({
    steps,
    deliverable: { step: of, field },
  });

  it('takes a required text its step declares, and keeps it', () => {
    const plan = named([step('fetch'), report()]);
    expect(parsePlan(plan).deliverable).toEqual({ step: 'report', field: 'text' });
    expect(parsePlan({ steps: [report()] })).not.toHaveProperty('deliverable');
    const single = report({ properties: { text: { type: ['string'] } } });
    expect(() => parsePlan(named([single]))).not.toThrow();
  });

  it.each([
    [
      'a step the plan does not have',
      named([report()], 'text', 'gone'),
      'deliverable: names step "gone", which is not in the plan',
    ],
    [
      'a step that declares no output',
      named([step('report')]),
      'deliverable: step "report" declares no outputSchema',
    ],
    [
      'a field its output does not declare',
      named([report()], 'summary'),
      'deliverable: the outputSchema of step "report" declares no property "summary" at its top level',
    ],
    [
      'a name every object has',
      named([report()], 'constructor'),
      'declares no property "constructor" at its top level',
    ],
    [
      'a path into the output',
      named([report()], 'text.body'),
      'declares no property "text.body" at its top level',
    ],
    [
      'a field that is not text',
      named([report({ properties: { text: { type: 'object' } } })]),
      'deliverable: "text" of step "report" is not declared as text',
    ],
    [
      'a field that may be something else than text',
      named([report({ properties: { text: { type: ['string', 'null'] } } })]),
      'deliverable: "text" of step "report" is not declared as text',
    ],
    [
      'a field of any type',
      named([report({ properties: { text: {} } })]),
      'deliverable: "text" of step "report" is not declared as text',
    ],
    [
      'a field the step may leave out',
      named([report({ required: [] })]),
      'deliverable: the outputSchema of step "report" does not require "text"',
    ],
    [
      'a field whose name every read hides the value of',
      named([report({ properties: { password: text }, required: ['password'] })], 'password'),
      'deliverable: every read hides what a field named "password" holds',
    ],
    [
      'a field whose name every read shows otherwise than the output holds it',
      named(
        [report({ properties: { 'te\u200Dxt': text }, required: ['te\u200Dxt'] })],
        'te\u200Dxt',
      ),
      'deliverable: the name "te\\u{200D}xt" holds a character nobody sees',
    ],
    [
      'a field nobody sees the whole name of, quoted as a reader sees it',
      named([report()], 'a\nb'),
      'declares no property "a\\nb" at its top level',
    ],
  ])('refuses %s, naming the deliverable', (_name, plan, problem) => {
    expect(problemsOf(plan)).toEqual([expect.stringContaining(problem)]);
  });

  it('is a Worker step’s: an approval step has nothing to hand over, neither has an operation step', () => {
    const approval = {
      key: 'go',
      kind: 'approval',
      prompt: 'Go on?',
      approver: { kind: 'requester' },
    };
    expect(problemsOf(named([step('a'), approval], 'text', 'go'))).toEqual([
      'deliverable: names step "go", an approval step — it produces nothing to hand over',
    ]);
    const operation = {
      key: 'act',
      kind: 'operation',
      operation: { gatekeeperId: randomUUID(), name: 'cert.replace' },
    };
    expect(problemsOf(named([step('a'), operation], 'text', 'act'))).toEqual([
      'deliverable: names step "act", an operation step — it produces nothing to hand over',
    ]);
  });
});

describe('planStep and samePlanEntry', () => {
  const plan = { steps: [step('a', { input: { n: 1 } }), step('b', { dependsOn: ['a'] })] };

  it('reads one entry of a stored plan, or null', () => {
    expect(planStep(plan, 'b')).toEqual(step('b', { dependsOn: ['a'] }));
    expect(planStep(plan, 'z')).toBeNull();
    expect(planStep({ steps: [{ key: 'a', worker: 'not a ref' }] }, 'a')).toBeNull();
    expect(planStep(null, 'a')).toBeNull();
    expect(planStep({ steps: 'nope' }, 'a')).toBeNull();
  });

  it('compares the whole entry as a JSON value, key order aside', () => {
    const reordered = {
      steps: [{ input: { n: 1 }, worker, key: 'a' }, step('b', { dependsOn: ['a'] })],
    };
    expect(samePlanEntry(plan, reordered, 'a')).toBe(true);
    expect(samePlanEntry(plan, plan, 'b')).toBe(true);
    const changed = { steps: [step('a', { input: { n: 2 } }), step('b', { dependsOn: ['a'] })] };
    expect(samePlanEntry(plan, changed, 'a')).toBe(false);
    expect(samePlanEntry(plan, changed, 'b')).toBe(true);
    // A field the new entry adds, even a default one, is a change.
    const widened = { steps: [step('a', { input: { n: 1 }, nested: false }), step('b')] };
    expect(samePlanEntry(plan, widened, 'a')).toBe(false);
    expect(samePlanEntry(plan, { steps: [step('a', { input: { n: 1 } })] }, 'b')).toBe(false);
    expect(samePlanEntry(plan, plan, 'z')).toBe(false);
  });
});

// S11 GO5c: what `propose_goal` and `revise_goal` refuse before a plan's other problems, each
// place named the way the console's plan editor finds it (`plan.steps.<i>.…`).
describe('refusePlanCredentials', () => {
  /** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
  const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';

  function refusalOf(plan: unknown): { readonly name: string; readonly details: unknown } {
    try {
      refusePlanCredentials(planShape(plan));
    } catch (err) {
      return err as { name: string; details: unknown };
    }
    throw new Error('expected the plan to be refused');
  }

  it('lets a plan whose every part reads back as written through', () => {
    expect(() =>
      refusePlanCredentials(
        planShape({
          steps: [step('a', { input: { host: 'db-1', note: 'rotate the key' } }), step('b')],
          acceptance: [{ key: 'ok', kind: 'requester_confirm', prompt: 'Is the report right?' }],
        }),
      ),
    ).not.toThrow();
  });

  it('refuses a credential in a call argument — under a secret field name, or by its value — naming every place', () => {
    const refused = refusalOf({
      steps: [
        step('a', { input: { host: 'db-1', password: 'anything' } }),
        step('b', { input: { targets: [{ name: 'x' }, { header: `Bearer ${FAKE}` }] } }),
      ],
    });
    expect(refused).toBeInstanceOf(TextCarriesCredentialsError);
    expect(refused.details).toEqual({
      field: 'plan.steps.0.input.password',
      suspectedSecretValues: 2,
      suspectedSecretPaths: ['plan.steps.0.input.password', 'plan.steps.1.input.targets.1.header'],
    });
    expect(JSON.stringify(refused)).not.toContain(FAKE);
  });

  it("refuses a credential in the deliverable's field (A3)", () => {
    const refused = refusalOf({
      steps: [step('a')],
      deliverable: { step: 'a', field: `Bearer ${FAKE}` },
    });
    expect(refused).toBeInstanceOf(TextCarriesCredentialsError);
    expect(refused.details).toMatchObject({ field: 'plan.deliverable.field' });
  });

  it('refuses one anywhere else in the plan — a confirmation prompt — the same way, before the plan’s other problems', () => {
    const plan = {
      steps: [step('a')],
      acceptance: [{ key: 'ok', kind: 'requester_confirm', prompt: `PGPASSWORD=${FAKE} worked?` }],
    };
    expect(refusalOf(plan).details).toEqual({
      field: 'plan.acceptance.0.prompt',
      suspectedSecretValues: 1,
      suspectedSecretPaths: ['plan.acceptance.0.prompt'],
    });
    // parsePlan alone still names it as a problem (a plan stored before, read back).
    expect(problemsOf(plan)).toHaveLength(1);
  });

  it('counts a schema literal under a secret-named key once (review #493 on #704)', () => {
    expect(
      refusalOf({ steps: [step('a', { input: { schema: { apiKey: { default: 'x1' } } } })] })
        .details,
    ).toEqual({
      field: 'plan.steps.0.input.schema.apiKey.default',
      suspectedSecretValues: 1,
      suspectedSecretPaths: ['plan.steps.0.input.schema.apiKey.default'],
    });
  });

  it('refuses a credential written as a key, not a value (legacy 444), naming the key only as shown', () => {
    const refused = refusalOf({
      steps: [step('a', { input: { headers: { [`Bearer ${FAKE}`]: true } } })],
      acceptance: [{ key: 'ok', kind: 'requester_confirm', prompt: 'Is it done?' }],
    });
    expect(refused).toBeInstanceOf(TextCarriesCredentialsError);
    expect(refused.details).toEqual({
      field: 'plan.steps.0.input.headers.Bearer [redacted]',
      suspectedSecretValues: 1,
      suspectedSecretPaths: ['plan.steps.0.input.headers.Bearer [redacted]'],
    });
    expect(JSON.stringify(refused)).not.toContain(FAKE);
  });

  it('reads a plan or start parameters stored before that with the key masked (legacy 444)', () => {
    const stored = planShape({ steps: [step('a', { input: { [`Bearer ${FAKE}`]: 'x' } })] });
    expect(workerSteps(planAsRead(stored))[0]?.input).toEqual({ 'Bearer [redacted]': 'x' });
    expect(procedureParametersAsRead({ site: 'main', [`sk-ant-${FAKE}`]: 1 })).toEqual({
      site: 'main',
      '[redacted]': 1,
    });
  });

  it('refuses a [redacted] mark copied from a read, naming where — before looking for credentials', () => {
    const refused = refusalOf({
      steps: [
        step('a', { input: { password: 'anything' } }),
        step('b', { input: { note: 'use [redacted] here' } }),
      ],
    });
    expect(refused).toBeInstanceOf(RedactedTextSubmittedError);
    expect(refused.details).toEqual({
      field: 'plan.steps.1.input.note',
      paths: ['plan.steps.1.input.note'],
    });
  });
});

describe('reviewRevisedPlan (S11 GO5c: an entry sent back as read)', () => {
  /** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
  const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
  const stored = planShape({
    steps: [
      step('a', { input: { host: 'db1', password: `${FAKE}A` } }),
      step('b', { input: { host: 'db1', password: `${FAKE}B` } }),
      step('z', { input: { note: 'family \u{1F468}\u200D\u{1F469}' } }),
    ],
    acceptance: [
      { key: 'ok', kind: 'requester_confirm', prompt: 'the \u{1F468}\u200D\u{1F469} photo' },
    ],
  });
  const read = planAsRead(stored);
  const [readA, readB, readZ] = read.steps as [WorkerPlanStep, WorkerPlanStep, WorkerPlanStep];

  function refusalOf(submitted: unknown): { readonly name: string; readonly details: unknown } {
    try {
      reviewRevisedPlan(planShape(submitted), stored);
    } catch (err) {
      return err as { name: string; details: unknown };
    }
    throw new Error('expected the revision to be refused');
  }

  it('the read differs from what is stored: a credential masked, a joiner spelled out', () => {
    expect(readA.input).toEqual({ host: 'db1', password: '[redacted]' });
    expect(JSON.stringify(readZ.input)).toContain('\\u{200D}');
    expect(read.acceptance?.[0]).toMatchObject({ prompt: expect.stringContaining('\\u{200D}') });
  });

  it('keeps the stored original of every entry sent back as read, in the order sent', () => {
    const added = step('c', { input: { host: 'db3' } });
    expect(
      reviewRevisedPlan(planShape({ ...read, steps: [readZ, readB, readA, added] }), stored),
    ).toEqual({
      steps: [stored.steps[2], stored.steps[1], stored.steps[0], added],
      acceptance: stored.acceptance,
    });
  });

  describe("A3: the plan's deliverable", () => {
    const named = (field: string): GoalPlan =>
      planShape({ steps: [step('a')], deliverable: { step: 'a', field } });

    it('is what was sent: kept, changed, added or taken out', () => {
      const { deliverable: _named, ...none } = named('text');
      for (const [sent, stored] of [
        [named('text'), named('text')],
        [named('summary'), named('text')],
        [named('text'), none],
        [none, named('text')],
      ] as const) {
        expect(reviewRevisedPlan(sent, stored)).toEqual(sent);
      }
    });

    it('sent as read keeps what is stored', () => {
      const stored = named('report\u200D');
      const read = planAsRead(stored);
      expect(read.deliverable?.field).not.toBe(stored.deliverable?.field);
      expect(reviewRevisedPlan(read, stored)).toEqual(stored);
    });

    it('newly written, carries no credential', () => {
      expect(() =>
        reviewRevisedPlan(named(`ghp_${'abcdefghij'.repeat(4)}`), named('text')),
      ).toThrow(TextCarriesCredentialsError);
    });
  });

  describe("a check's intent (RS2)", () => {
    const observe = (key: string, extra: Record<string, unknown> = {}, state = 'running') => ({
      kind: 'observe_predicate',
      key,
      check: {
        gatekeeperId: worker.definitionId,
        operation: 'svc.status',
        params: { name: 'web', password: `${FAKE}C` },
        expect: { path: 'state', op: 'eq', value: state },
      },
      ...extra,
    });
    const hold = { intent: 'hold' };
    const withChecks = (...acceptance: object[]) => planShape({ steps: [step('a')], acceptance });
    const held = withChecks(observe('up', hold), observe('new'));

    it('is as sent, and the call it is said of stays as stored when that is as read', () => {
      expect(reviewRevisedPlan(planAsRead(held), held)).toEqual(held);
      expect(parsePlan(held).acceptance).toEqual(held.acceptance);
      const [up, added] = planAsRead(held).acceptance as unknown as [{ intent?: string }, object];
      const { intent: _dropped, ...changes } = up;
      const swapped = planShape({
        steps: [step('a')],
        acceptance: [changes, { ...added, ...hold }],
      });
      // The masked password of each is not what the writer wrote, so it is not refused.
      expect(reviewRevisedPlan(swapped, held).acceptance).toEqual([
        observe('up'),
        observe('new', hold),
      ]);
    });

    it('does not carry a masked value into a call that changed with it', () => {
      const [up] = planAsRead(held).acceptance as unknown as [{ check: object }];
      const changed = { ...up, check: { ...up.check, operation: 'svc.other' } };
      expect(() => reviewRevisedPlan(withChecks(changed), held)).toThrow(
        RedactedTextSubmittedError,
      );
    });

    it('takes `change` as none said, and stores none', () => {
      const plan = withChecks(observe('up', { intent: 'change' }, 'stopped'));
      expect(parsePlan(plan).acceptance).toStrictEqual([observe('up', {}, 'stopped')]);
    });
  });

  it('restores leaf by leaf: a value left as read beside a changed one keeps what is stored', () => {
    expect(
      reviewRevisedPlan(planShape({ ...read, steps: [{ ...readA, maxAttempts: 2 }] }), stored)
        .steps,
    ).toEqual([{ ...stored.steps[0], maxAttempts: 2 }]);
  });

  it('checks only what was written, refused at its place in the plan sent', () => {
    expect(
      refusalOf({
        ...read,
        steps: [readB, { ...readA, input: { host: 'db1', password: '[redacted]!' } }],
      }),
    ).toMatchObject({
      name: 'RedactedTextSubmittedError',
      details: { field: 'plan.steps.1.input.password', paths: ['plan.steps.1.input.password'] },
    });
    expect(
      refusalOf({
        ...read,
        acceptance: [{ key: 'ok', kind: 'requester_confirm', prompt: `PGPASSWORD=${FAKE}` }],
      }),
    ).toMatchObject({
      name: 'TextCarriesCredentialsError',
      details: { field: 'plan.acceptance.0.prompt', suspectedSecretValues: 1 },
    });
    // A value left as read is not counted with what was written.
    expect(
      refusalOf({
        steps: [{ ...readA, maxAttempts: 2 }],
        acceptance: [{ key: 'ok', kind: 'requester_confirm', prompt: `PGPASSWORD=${FAKE}` }],
      }),
    ).toMatchObject({
      name: 'TextCarriesCredentialsError',
      details: {
        field: 'plan.acceptance.0.prompt',
        suspectedSecretValues: 1,
        suspectedSecretPaths: ['plan.acceptance.0.prompt'],
      },
    });
  });

  it('gives a masked value back only with its whole call argument sent as read (review #493 on #704)', () => {
    const withRows = planShape({
      steps: [
        step('t', {
          input: {
            targets: [
              { host: 'h1', password: `${FAKE}1` },
              { host: 'h2', password: `${FAKE}2` },
            ],
            tokens: [`${FAKE}A`, `${FAKE}B`],
          },
        }),
      ],
    });
    const [readT] = planAsRead(withRows).steps as [WorkerPlanStep];
    const input = readT.input as {
      targets: { host: string; password: string }[];
      tokens: string[];
    };
    const refusedAt = (changed: Record<string, unknown>) => {
      try {
        reviewRevisedPlan(
          planShape({ steps: [{ ...readT, input: { ...input, ...changed } }] }),
          withRows,
        );
      } catch (err) {
        return { name: (err as Error).name, details: (err as { details: unknown }).details };
      }
      throw new Error('expected the revision to be refused');
    };
    // A row deleted, two rows swapped, an item deleted, a host changed: each [redacted] left in the
    // changed input is refused where it stands — never filled with whatever was stored there.
    expect(refusedAt({ targets: [input.targets[1]] })).toEqual({
      name: 'RedactedTextSubmittedError',
      details: { field: 'plan.steps.0.input.targets.0.password', paths: expect.any(Array) },
    });
    expect(refusedAt({ targets: [input.targets[1], input.targets[0]] })).toMatchObject({
      details: { field: 'plan.steps.0.input.targets.0.password' },
    });
    expect(refusedAt({ tokens: [input.tokens[1]] })).toMatchObject({
      details: { field: 'plan.steps.0.input.targets.0.password' },
    });
    expect(
      refusedAt({ targets: [{ ...input.targets[0], host: 'h9' }, input.targets[1]] }),
    ).toMatchObject({ details: { field: 'plan.steps.0.input.targets.0.password' } });
    // The whole input as read, the step changed elsewhere: given back as stored.
    expect(
      reviewRevisedPlan(planShape({ steps: [{ ...readT, maxAttempts: 2 }] }), withRows).steps,
    ).toEqual([{ ...withRows.steps[0], maxAttempts: 2 }]);
  });

  it('gives a masked value back only with its whole call sent as read: its Worker, gate and place too (review #493 on #704)', () => {
    const [gateA1, gateA2] = [randomUUID(), randomUUID()];
    const other = { definitionId: randomUUID(), version: 1 };
    const action = (gatekeeperId: string, password: string) => ({
      gatekeeperId,
      operation: 'svc.restart',
      params: { password },
    });
    const check = (gatekeeperId: string, password: string) => ({
      ...action(gatekeeperId, password),
      expect: { path: 'ok', op: 'eq', value: true },
    });
    const calls = planShape({
      steps: [
        step('a', {
          reconcile: [
            { action: action(gateA1, `${FAKE}1`), check: check(gateA1, `${FAKE}1`) },
            { action: action(gateA2, `${FAKE}2`), check: check(gateA2, `${FAKE}2`) },
          ],
        }),
        step('b', { input: { password: `${FAKE}B` } }),
        step('c', {
          acceptance: [
            { kind: 'observe_predicate', key: 'x', check: check(gateA1, `${FAKE}X`) },
            { kind: 'observe_predicate', key: 'y', check: check(gateA2, `${FAKE}Y`) },
          ],
        }),
      ],
    });
    const [readA, readB, readC] = planAsRead(calls).steps as [
      WorkerPlanStep,
      WorkerPlanStep,
      WorkerPlanStep,
    ];
    const [first, second] = readA.reconcile as [
      NonNullable<WorkerPlanStep['reconcile']>[number],
      NonNullable<WorkerPlanStep['reconcile']>[number],
    ];
    const fieldOf = (steps: unknown[]) => {
      try {
        reviewRevisedPlan(planShape({ steps }), calls);
      } catch (err) {
        expect((err as Error).name).toBe('RedactedTextSubmittedError');
        return (err as { details: { field: string } }).details.field;
      }
      throw new Error('expected the revision to be refused');
    };
    // A reconcile declaration taken out: the one left is not given the first one's value.
    expect(fieldOf([{ ...readA, reconcile: [second] }, readB, readC])).toBe(
      'plan.steps.0.reconcile.0.action.params.password',
    );
    // An action pointed at another gate, its params left as read.
    expect(
      fieldOf([
        {
          ...readA,
          reconcile: [{ ...first, action: { ...first.action, gatekeeperId: gateA2 } }, second],
        },
        readB,
        readC,
      ]),
    ).toBe('plan.steps.0.reconcile.0.action.params.password');
    // Another Worker, the input left as read.
    expect(fieldOf([readA, { ...readB, worker: other }, readC])).toBe(
      'plan.steps.1.input.password',
    );
    // A step's acceptance check taken out: the one left is matched by its key, not its place,
    // so y keeps its own value and never x's.
    const [, checkY] = readC.acceptance as [unknown, unknown];
    expect(
      reviewRevisedPlan(
        planShape({ steps: [readA, readB, { ...readC, acceptance: [checkY] }] }),
        calls,
      ).steps[2],
    ).toEqual({ ...calls.steps[2], acceptance: [workerSteps(calls)[2]?.acceptance?.[1]] });
    // y's check pointed at x's gate, its params left as read: not y's call any more.
    const [, shownY] = readC.acceptance as [unknown, { check: Record<string, unknown> }];
    expect(
      fieldOf([
        readA,
        readB,
        { ...readC, acceptance: [{ ...shownY, check: { ...shownY.check, gatekeeperId: gateA1 } }] },
      ]),
    ).toBe('plan.steps.2.acceptance.0.check.params.password');
    // Every call as read, only the attempts changed: each is the stored call.
    expect(
      reviewRevisedPlan(
        planShape({
          steps: [readA, readB, readC].map((entry) => ({ ...entry, maxAttempts: 2 })),
        }),
        calls,
      ).steps,
    ).toEqual(calls.steps.map((entry) => ({ ...entry, maxAttempts: 2 })));
  });

  it('a key the read masked (legacy 444): sent back as read it is the stored call; changed, it is refused where it stands', () => {
    // Stored before keys were checked: a credential written as a field name.
    const keyed = planShape({
      steps: [step('k', { input: { host: 'db1', headers: { [`Bearer ${FAKE}`]: true } } })],
    });
    const [readK] = planAsRead(keyed).steps as [WorkerPlanStep];
    expect(readK.input).toEqual({ host: 'db1', headers: { 'Bearer [redacted]': true } });
    // The writer wrote nothing new there: the stored call, never refused for the mask a read showed.
    expect(reviewRevisedPlan(planShape({ steps: [readK] }), keyed)).toEqual(keyed);
    expect(
      reviewRevisedPlan(planShape({ steps: [{ ...readK, maxAttempts: 2 }] }), keyed).steps,
    ).toEqual([{ ...keyed.steps[0], maxAttempts: 2 }]);
    // Changed anywhere, the input is as sent: the masked key left in it is refused at its place.
    let refused: { name: string; details: unknown } | undefined;
    try {
      reviewRevisedPlan(
        planShape({ steps: [{ ...readK, input: { ...(readK.input as object), host: 'db2' } }] }),
        keyed,
      );
    } catch (err) {
      refused = { name: (err as Error).name, details: (err as { details: unknown }).details };
    }
    expect(refused).toEqual({
      name: 'RedactedTextSubmittedError',
      details: {
        field: 'plan.steps.0.input.headers.Bearer [redacted]',
        paths: ['plan.steps.0.input.headers.Bearer [redacted]'],
      },
    });
  });

  it('never brings one entry’s original along with another’s read', () => {
    // b's read under a new key is a new entry, checked — not b.
    expect(refusalOf({ ...read, steps: [readA, { ...readB, key: 'd' }] })).toMatchObject({
      name: 'RedactedTextSubmittedError',
      details: { field: 'plan.steps.1.input.password' },
    });
    // b's read under a's key equals a's own read, so it is a — with a's original, never b's.
    const revised = reviewRevisedPlan(
      planShape({ ...read, steps: [{ ...readB, key: 'a' }] }),
      stored,
    );
    expect(revised.steps).toEqual([stored.steps[0]]);
  });
});

describe('parsePlan — output schemas and input bindings (S11 GO5d-1)', () => {
  const hosts = {
    type: 'object',
    properties: {
      hosts: { type: 'array', items: { type: 'string' } },
      target: { type: 'object', properties: { zone: { type: 'string' } } },
      meta: { type: 'object' },
    },
    required: ['hosts'],
    additionalProperties: false,
  };
  const scan = step('scan', { outputSchema: hosts });

  it('accepts a binding from a step it depends on that declares its output', () => {
    const plan = parsePlan({
      steps: [
        scan,
        step('apply', {
          dependsOn: ['scan'],
          input: { mode: 'safe', target: { region: 'lab' } },
          bindings: [
            { to: 'host', from: 'scan', path: 'hosts[0]' },
            { to: 'target.zone', from: 'scan', path: 'target.zone' },
            { to: 'all', from: 'scan', path: '@' },
            { to: 'count', from: 'scan', path: 'length(hosts)' },
            { to: 'extra', from: 'scan', path: 'meta.anything.below' },
          ],
        }),
      ],
    });
    expect(workerSteps(plan)[1]?.bindings).toHaveLength(5);
  });

  it('refuses a binding from a step not depended on, or one without an output schema', () => {
    expect(
      problemsOf({
        steps: [
          scan,
          step('raw'),
          step('apply', {
            dependsOn: ['raw'],
            bindings: [
              { to: 'host', from: 'scan', path: 'hosts[0]' },
              { to: 'note', from: 'raw', path: 'text' },
            ],
          }),
        ],
      }),
    ).toEqual([
      'step "apply": bindings[0]: takes from step "scan", which this step does not depend on — add it to dependsOn',
      'step "apply": bindings[1]: step "raw" declares no outputSchema — a binding takes only from a declared output',
    ]);
  });

  it('legacy 455: says first that the step a binding takes from is not in the plan, or is the step itself', () => {
    expect(
      problemsOf({
        steps: [
          scan,
          step('apply', {
            dependsOn: ['scan'],
            bindings: [
              { to: 'host', from: 'scna', path: 'hosts[0]' },
              { to: 'again', from: 'apply', path: 'hosts[0]' },
              { to: 'ok', from: 'scan', path: 'hosts[0]' },
            ],
          }),
        ],
      }),
    ).toEqual([
      'step "apply": bindings[0]: takes from step "scna", which is not in the plan',
      'step "apply": bindings[1]: takes from this step itself — a binding takes from a step this one depends on',
    ]);
  });

  it('refuses a path that does not compile, reads nothing, goes through a reserved field, or that the schema rules out', () => {
    const problems = problemsOf({
      steps: [
        scan,
        step('apply', {
          dependsOn: ['scan'],
          bindings: [
            { to: 'a', from: 'scan', path: 'hosts[' },
            { to: 'b', from: 'scan', path: '`1`' },
            { to: 'c', from: 'scan', path: 'hosts.__proto__' },
            { to: 'd', from: 'scan', path: 'hostz[0]' },
            { to: 'e', from: 'scan', path: 'hosts.name' },
            { to: 'f', from: 'scan', path: 'target[0]' },
          ],
        }),
      ],
    });
    expect(problems).toHaveLength(6);
    expect(problems[0]).toMatch(
      /^step "apply": bindings\[0\]: path "hosts\[" is not a JMESPath expression/,
    );
    expect(problems.slice(1)).toEqual([
      'step "apply": bindings[1]: path "`1`" reads nothing from the output',
      'step "apply": bindings[2]: path "hosts.__proto__" goes through __proto__',
      'step "apply": bindings[3]: path "hostz[0]": the output schema does not declare "hostz" in the output of step "scan"',
      'step "apply": bindings[4]: path "hosts.name": hosts is not an object in the output schema of step "scan"',
      'step "apply": bindings[5]: path "target[0]": target is not a list in the output schema of step "scan"',
    ]);
  });

  it('refuses a step whose bindings together do too much, each of them allowed', () => {
    const plan = (bindings: number) => ({
      steps: [
        scan,
        step('apply', {
          dependsOn: ['scan'],
          bindings: Array.from({ length: bindings }, (_, i) => ({
            to: `f${i}`,
            from: 'scan',
            path: `hosts[*].{${Array.from({ length: 40 }, (_, j) => `f${j}: @`).join(', ')}}`,
          })),
        }),
      ],
    });
    expect(() => parsePlan(plan(5))).not.toThrow();
    expect(problemsOf(plan(6))).toEqual([
      'step "apply": its bindings together do too much on what they read — take fewer values, or simpler paths',
    ]);
  });

  it('refuses bindings that put their values at the same field or inside each other, or over a written value', () => {
    expect(
      problemsOf({
        steps: [
          scan,
          step('apply', {
            dependsOn: ['scan'],
            input: { host: 'fixed', target: 'lab' },
            bindings: [
              { to: 'node', from: 'scan', path: 'hosts[0]' },
              { to: 'node.name', from: 'scan', path: 'hosts[1]' },
              { to: 'node', from: 'scan', path: 'hosts[2]' },
              { to: 'host', from: 'scan', path: 'hosts[3]' },
              { to: 'target.zone', from: 'scan', path: 'target.zone' },
            ],
          }),
        ],
      }),
    ).toEqual([
      'step "apply": bindings[1]: puts its value at "node.name", where bindings[0] puts its own at "node"',
      'step "apply": bindings[2]: puts its value at "node", where bindings[0] puts its own at "node"',
      'step "apply": bindings[3]: the input already has a value at "host" — take it out of the input, or bind another field',
      'step "apply": bindings[4]: the input already has a value at "target" — take it out of the input, or bind another field',
    ]);
    expect(
      problemsOf({
        steps: [
          scan,
          step('apply', {
            dependsOn: ['scan'],
            input: 'a sentence',
            bindings: [{ to: 'host', from: 'scan', path: 'hosts[0]' }],
          }),
        ],
      }),
    ).toEqual([
      'step "apply": the input must be an object when the step has bindings — a binding fills a field of it',
    ]);
  });

  it('refuses an output schema the shared subset does not accept, at its place', () => {
    expect(problemsOf({ steps: [step('scan', { outputSchema: { type: 'array' } })] })).toEqual([
      "steps.0.outputSchema.type: a step's output is an object: the schema's root must be type 'object'",
    ]);
  });

  it('a revision keeps a stored output schema and bindings sent back as read, and checks a changed one', () => {
    const stored = planShape({
      steps: [
        step('scan', {
          outputSchema: {
            type: 'object',
            properties: { 'zone\u200D': { type: 'string', description: 'the zone\u200D' } },
          },
        }),
        step('apply', {
          dependsOn: ['scan'],
          bindings: [{ to: 'zone', from: 'scan', path: '"zone\u200D"' }],
        }),
      ],
    });
    const read = planAsRead(stored);
    expect(JSON.stringify(workerSteps(read)[0]?.outputSchema)).toContain('\\u{200D}');
    expect(reviewRevisedPlan(planShape(read), stored)).toEqual(stored);
    // A changed schema is as sent.
    const changed = {
      ...read,
      steps: [{ ...read.steps[0], outputSchema: { type: 'object' } }, read.steps[1]],
    };
    expect(workerSteps(reviewRevisedPlan(planShape(changed), stored))[0]?.outputSchema).toEqual({
      type: 'object',
    });
  });
});

describe('a step’s WorkerSpec (S11 GO8a)', () => {
  /** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
  const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';

  it('takes what a step sets differently, and refuses one that sets nothing or a field it does not know', () => {
    expect(
      workerSteps(
        parsePlan({
          steps: [step('a', { spec: { instructions: 'Only the backups.', tokenBudget: 4000 } })],
        }),
      )[0]?.spec,
    ).toEqual({ instructions: 'Only the backups.', tokenBudget: 4000 });
    expect(problemsOf({ steps: [step('a', { spec: {} })] }).join(' ')).toMatch(/sets nothing/);
    // Its fields are the only ones: a prompt of its own would replace the definition's.
    expect(problemsOf({ steps: [step('a', { spec: { systemPrompt: 'x' } })] }).join(' ')).toMatch(
      /systemPrompt/,
    );
    expect(problemsOf({ steps: [step('a', { spec: { instructions: '   ' } })] })).toHaveLength(1);
    expect(problemsOf({ steps: [step('a', { spec: { gates: ['not-a-gate-id'] } })] })).toHaveLength(
      1,
    );
    expect(problemsOf({ steps: [step('a', { spec: { tokenBudget: 0 } })] })).toHaveLength(1);
  });

  it('refuses a suspected credential in its instructions at its place', () => {
    try {
      refusePlanCredentials(
        planShape({ steps: [step('a', { spec: { instructions: `PGPASSWORD=${FAKE}` } })] }),
      );
      throw new Error('expected the plan to be refused');
    } catch (err) {
      expect(err).toBeInstanceOf(TextCarriesCredentialsError);
      expect((err as TextCarriesCredentialsError).details).toMatchObject({
        field: 'plan.steps.0.spec.instructions',
        suspectedSecretValues: 1,
      });
    }
  });

  it('is part of the step: a change to it is another step (invariant 2 — admitted afresh)', () => {
    const before = { steps: [step('a', { spec: { tokenBudget: 4000 } })] };
    const after = { steps: [step('a', { spec: { tokenBudget: 3000 } })] };
    expect(samePlanEntry(before, before, 'a')).toBe(true);
    expect(samePlanEntry(before, after, 'a')).toBe(false);
    expect(samePlanEntry({ steps: [step('a')] }, before, 'a')).toBe(false);
  });

  it('sent back as read keeps what is stored; changed, it is as sent', () => {
    const stored = planShape({
      steps: [step('a', { spec: { instructions: 'family \u{1F468}‍\u{1F469} photos' } })],
    });
    const [readA] = planAsRead(stored).steps as [WorkerPlanStep];
    expect(JSON.stringify(readA.spec)).toContain('\\u{200D}');
    expect(reviewRevisedPlan(planShape({ steps: [readA] }), stored)).toEqual(stored);
    const changed = { ...readA, spec: { ...readA.spec, tokenBudget: 10 } };
    expect(
      workerSteps(reviewRevisedPlan(planShape({ steps: [changed] }), stored))[0]?.spec,
    ).toEqual(changed.spec);
  });
});

describe('parsePlan — S11 GO14 filesFrom', () => {
  it('accepts steps it depends on, and keeps the list as written', () => {
    const plan = parsePlan({
      steps: [step('a'), step('b'), step('c', { dependsOn: ['a', 'b'], filesFrom: ['b', 'a'] })],
    });
    expect(workerSteps(plan)[2]?.filesFrom).toEqual(['b', 'a']);
    expect(workerSteps(plan)[0]?.filesFrom).toBeUndefined();
  });

  it('refuses a step not in the plan, the step itself, one not depended on, and a step named twice', () => {
    expect(
      problemsOf({
        steps: [
          step('a'),
          step('b'),
          step('c', { dependsOn: ['a'], filesFrom: ['x', 'c', 'b', 'a', 'a'] }),
        ],
      }),
    ).toEqual([
      'step "c": filesFrom[0]: names step "x", which is not in the plan',
      'step "c": filesFrom[1]: names this step itself — a step reads the files of a step it depends on',
      'step "c": filesFrom[2]: names step "b", which this step does not depend on — add it to dependsOn',
      'step "c": filesFrom[4]: names step "a" again — name each step once',
    ]);
  });

  it('refuses an empty list, more than eight steps, and a key that is not a step key', () => {
    const many = Array.from({ length: 9 }, (_, i) => `s${i}`);
    expect(problemsOf({ steps: [step('a', { filesFrom: [] })] }).join('\n')).toContain('filesFrom');
    expect(
      problemsOf({
        steps: [...many.map((key) => step(key)), step('z', { dependsOn: many, filesFrom: many })],
      }).join('\n'),
    ).toContain('filesFrom');
    expect(
      problemsOf({ steps: [step('a'), step('b', { dependsOn: ['a'], filesFrom: ['../a'] })] }).join(
        '\n',
      ),
    ).toContain('filesFrom');
  });
});
