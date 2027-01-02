import { randomUUID } from 'node:crypto';
import type { OutputSchema, ProcedureStep } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  RedactedTextSubmittedError,
  TextCarriesCredentialsError,
} from '../../governance/redaction/index.js';
import {
  PROCEDURE_CONFIRM_KEY,
  type ProcedureTemplate,
  expandProcedure,
  procedureConfirmCheck,
  procedureMakesGoal,
  procedureTemplateProblems,
  refuseProcedureParameters,
} from './from-procedure.js';
import { GoalPlanValidationError, parsePlan } from './plan.js';

/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
const TOKEN = `ghp_${FAKE}456789`;
const DEF = randomUUID();
const GATE = randomUUID();

const SITE: OutputSchema = {
  type: 'object',
  properties: {
    site: { type: 'string', minLength: 1 },
    hosts: { type: 'array', items: { type: 'string' } },
  },
  required: ['site'],
  additionalProperties: false,
};
/** {@link SITE}, taking other parameters too. */
const OPEN: OutputSchema = { type: 'object', properties: { site: { type: 'string' } } };
const HOSTS: OutputSchema = {
  type: 'object',
  properties: { hosts: { type: 'array', items: { type: 'string' } } },
};

const worker = (fields: Record<string, unknown> = {}): ProcedureStep =>
  ({ kind: 'worker', definitionId: DEF, version: 1, ...fields }) as ProcedureStep;

function template(
  steps: readonly ProcedureStep[],
  parameters: OutputSchema | null = null,
): ProcedureTemplate {
  return {
    id: randomUUID(),
    version: 3,
    name: 'renew',
    steps,
    parameters,
    pinnedOperations: null,
  };
}

/** The problems `fn` is refused with. */
function problemsOf(fn: () => unknown): readonly string[] {
  try {
    fn();
  } catch (err) {
    if (err instanceof GoalPlanValidationError) return err.problems;
    throw err;
  }
  throw new Error('expected a GoalPlanValidationError');
}

/** How a plan's check refuses a binding from a step that is in the plan but not waited for. */
const NOT_WAITED =
  'which this step does not depend on — add it to dependsOn, beside every other step this one has to wait for: a step that says dependsOn waits for those alone';

describe('expandProcedure (S11 GO5d-2)', () => {
  it('makes a plan of the worker steps, one after another, keyed by their place', () => {
    const plan = expandProcedure(
      template([
        worker({ input: { scope: 'all' } }),
        { kind: 'verify', description: 'The certificates are renewed.' },
        worker({ maxAttempts: 2 }),
      ]),
      undefined,
    );
    expect(plan).toEqual({
      steps: [
        { key: 'step-1', worker: { definitionId: DEF, version: 1 }, input: { scope: 'all' } },
        {
          key: 'step-3',
          worker: { definitionId: DEF, version: 1 },
          dependsOn: ['step-1'],
          maxAttempts: 2,
        },
      ],
      acceptance: [
        {
          kind: 'requester_confirm',
          key: PROCEDURE_CONFIRM_KEY,
          prompt: 'The certificates are renewed.',
        },
      ],
    });
    expect(() => parsePlan(plan)).not.toThrow();
  });

  it('keeps the keys, dependencies, contracts and step bindings a template states', () => {
    const plan = expandProcedure(
      template([
        worker({ key: 'fetch', outputSchema: HOSTS }),
        worker({ key: 'audit', dependsOn: [] }),
        worker({
          key: 'apply',
          dependsOn: ['fetch'],
          bindings: [{ to: 'target.hosts', from: 'fetch', path: 'hosts' }],
        }),
      ]),
      undefined,
    ) as { steps: Record<string, unknown>[] };
    expect(plan.steps.map((step) => [step.key, step.dependsOn])).toEqual([
      ['fetch', undefined],
      ['audit', []],
      ['apply', ['fetch']],
    ]);
    expect(plan.steps[0]?.outputSchema).toEqual(HOSTS);
    expect(plan.steps[2]?.bindings).toEqual([{ to: 'target.hosts', from: 'fetch', path: 'hosts' }]);
    expect(() => parsePlan(plan)).not.toThrow();
  });

  it('a step that says no dependsOn waits for the step before it, then the earlier ones it takes from (GO19b-4)', () => {
    const plan = expandProcedure(
      template(
        [
          worker({ key: 'scan', outputSchema: HOSTS }),
          worker({ key: 'audit', outputSchema: HOSTS }),
          worker({ key: 'fetch', outputSchema: HOSTS }),
          worker({
            key: 'apply',
            bindings: [
              { to: 'site', from: '$params', path: 'site' },
              { to: 'audited', from: 'audit', path: 'hosts' },
              { to: 'hosts', from: 'scan', path: 'hosts' },
              { to: 'fetched', from: 'fetch', path: 'hosts' },
              { to: 'first', from: 'scan', path: 'hosts[0]' },
            ],
          }),
          // What it says stands, whatever it takes from.
          worker({ key: 'check', dependsOn: ['scan', 'apply'] }),
        ],
        SITE,
      ),
      { site: 'main' },
    ) as { steps: Record<string, unknown>[] };
    expect(plan.steps.map((step) => step.dependsOn)).toEqual([
      undefined,
      ['scan'],
      ['audit'],
      ['fetch', 'audit', 'scan'],
      ['scan', 'apply'],
    ]);
    expect(() => parsePlan(plan)).not.toThrow();
  });

  describe("A3: the worker step whose field is the goal's deliverable", () => {
    const TEXT = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
    const writes = (extra: Record<string, unknown> = {}) =>
      worker({ outputSchema: TEXT, deliverable: { field: 'text' }, ...extra });

    it("becomes the plan's, by the key the step gets", () => {
      for (const [steps, key] of [
        [[worker(), writes()], 'step-2'],
        [[writes({ key: 'report' }), worker()], 'report'],
      ] as const) {
        const plan = expandProcedure(template(steps), undefined);
        expect(plan).toMatchObject({ deliverable: { step: key, field: 'text' } });
        expect(parsePlan(plan).steps.every((step) => !('deliverable' in step))).toBe(true);
        expect(procedureTemplateProblems(template(steps))).toEqual([]);
        expect(procedureMakesGoal(template(steps))).toBe(true);
      }
    });

    it('is one at most, and a field its step declares', () => {
      const two = template([writes({ key: 'a' }), writes({ key: 'b' })]);
      const said = 'Procedure step 2 says the goal\'s deliverable is its own, and so does step "a"';
      expect(() => expandProcedure(two, undefined)).toThrow(said);
      expect(procedureMakesGoal(two)).toBe(false);
      expect(procedureTemplateProblems(two)).toEqual([expect.stringContaining(said)]);
      expect(
        procedureTemplateProblems(template([writes({ deliverable: { field: 'summary' } })])),
      ).toEqual([
        expect.stringContaining(
          'the plan it makes: deliverable: the outputSchema of step "step-1" declares no property "summary"',
        ),
      ]);
    });
  });

  it('fills the $params bindings in from the parameters, so the plan is concrete', () => {
    const plan = expandProcedure(
      template(
        [
          worker({
            key: 'fetch',
            input: { mode: 'safe', target: { port: 443 } },
            bindings: [
              { to: 'target.site', from: '$params', path: 'site' },
              { to: 'first', from: '$params', path: 'hosts[0]' },
            ],
          }),
        ],
        SITE,
      ),
      { site: 'main', hosts: ['web-1', 'web-2'] },
    ) as { steps: Record<string, unknown>[] };
    expect(plan.steps[0]).toEqual({
      key: 'fetch',
      worker: { definitionId: DEF, version: 1 },
      input: { mode: 'safe', target: { port: 443, site: 'main' }, first: 'web-1' },
    });
  });

  it('checks the parameters against the schema, places under fromProcedure.parameters', () => {
    const steps = [worker({ bindings: [{ to: 'site', from: '$params', path: 'site' }] })];
    expect(problemsOf(() => expandProcedure(template(steps, SITE), undefined))).toEqual([
      'fromProcedure.parameters.site: required, missing',
    ]);
    expect(
      problemsOf(() => expandProcedure(template(steps, SITE), { site: '', extra: 1 })),
    ).toEqual([
      'fromProcedure.parameters.site: shorter than 1 characters',
      'fromProcedure.parameters.extra: not declared by the schema (additionalProperties is false)',
    ]);
    expect(problemsOf(() => expandProcedure(template([worker()]), { site: 'main' }))).toEqual([
      expect.stringMatching(
        /^fromProcedure\.parameters: Procedure .* version 3 takes no parameters$/,
      ),
    ]);
    // Nothing given to a Procedure that takes none is fine.
    expect(() => expandProcedure(template([worker()]), {})).not.toThrow();
  });

  it('a $params binding that selects nothing, or clashes with the input or another binding, is a problem', () => {
    const optional: OutputSchema = {
      type: 'object',
      properties: { site: { type: 'string' }, region: { type: 'string' } },
    };
    expect(
      problemsOf(() =>
        expandProcedure(
          template(
            [worker({ bindings: [{ to: 'region', from: '$params', path: 'region' }] })],
            optional,
          ),
          { site: 'main' },
        ),
      ),
    ).toEqual(['step "step-1": bindings[0]: selects nothing of fromProcedure.parameters (region)']);
    expect(
      problemsOf(() =>
        expandProcedure(
          template(
            [
              worker({ key: 'fetch', outputSchema: HOSTS }),
              worker({
                input: { site: 'fixed' },
                bindings: [
                  { to: 'site', from: '$params', path: 'site' },
                  { to: 'target', from: '$params', path: 'site' },
                  { to: 'target.hosts', from: 'fetch', path: 'hosts' },
                  { to: 'target.name', from: '$params', path: 'site' },
                ],
              }),
            ],
            optional,
          ),
          { site: 'main' },
        ),
      ),
    ).toEqual([
      'step "step-2": bindings[0]: the input already has a value at "site" — take it out of the input, or bind another field',
      'step "step-2": bindings[1]: puts its value at "target", where the binding from step "fetch" puts its own at "target.hosts"',
      'step "step-2": bindings[3]: puts its value at "target.name", where bindings[1] puts its own at "target"',
    ]);
    expect(
      problemsOf(() =>
        expandProcedure(
          template(
            [worker({ input: [1], bindings: [{ to: 'site', from: '$params', path: 'site' }] })],
            optional,
          ),
          { site: 'main' },
        ),
      ),
    ).toEqual([
      'step "step-1": the input must be an object when the step has bindings — a binding fills a field of it',
    ]);
  });

  it('makes a verify step with a check the platform’s, and the others one confirmation', () => {
    const observe = {
      kind: 'observe_predicate' as const,
      key: 'renewed',
      check: {
        gatekeeperId: GATE,
        operation: 'cert.status',
        params: { name: 'web' },
        expect: { path: 'state', op: 'eq' as const, value: 'valid' },
      },
    };
    const plan = expandProcedure(
      template([
        worker(),
        { kind: 'verify', description: 'The old certificate is revoked.' },
        { kind: 'verify', description: 'renewed', check: observe },
        { kind: 'verify', description: 'The owner was told.' },
      ]),
      undefined,
    ) as { acceptance: unknown[] };
    expect(plan.acceptance).toEqual([
      observe,
      {
        kind: 'requester_confirm',
        key: PROCEDURE_CONFIRM_KEY,
        prompt: '1. The old certificate is revoked.\n2. The owner was told.',
      },
    ]);
    expect(() => parsePlan(plan)).not.toThrow();
    // RS2: an intent a later version stored stays the check's own, beside its call.
    const held = { ...observe, intent: 'hold' as const };
    expect(
      expandProcedure(
        template([worker(), { kind: 'verify', description: 'still valid', check: held }]),
        undefined,
      ),
    ).toMatchObject({ acceptance: [held] });
  });

  it('makes no plan of a worker step that says its own acceptance, and publishes none (OC-0)', () => {
    const acceptance = [
      {
        kind: 'observe_compare' as const,
        key: 'as_reported',
        reading: { path: 'hosts' },
        observe: { gatekeeperId: GATE, operation: 'cert.hosts', path: 'hosts' },
        relation: 'same_set' as const,
      },
    ];
    const made = template([worker(), worker({ key: 'fetch', acceptance })]);
    const problem =
      'step "fetch": acceptance: this version makes no plan of a Procedure whose worker step says its own';
    expect(problemsOf(() => expandProcedure(made, undefined))).toEqual([problem]);
    expect(procedureTemplateProblems(made)).toEqual([problem]);
    expect(procedureMakesGoal(made)).toBe(false);
    // Whatever the checks are: none of them would reach the plan.
    const served = {
      kind: 'observe_absent' as const,
      key: 'gone',
      check: { gatekeeperId: GATE, operation: 'cert.get' },
    };
    expect(procedureTemplateProblems(template([worker({ acceptance: [served] })]))).toHaveLength(1);
  });

  it('makes no plan of checks alone', () => {
    expect(
      problemsOf(() =>
        expandProcedure(template([{ kind: 'verify', description: 'Done.' }]), undefined),
      ),
    ).toEqual([
      "the Procedure has no step that runs a Worker or takes an action — a goal's plan has at least one",
    ]);
  });
});

describe('procedureTemplateProblems (S11 GO5d-2)', () => {
  it('passes a template whose plan passes, $params checked against the schema only', () => {
    expect(
      procedureTemplateProblems(
        template(
          [
            worker({
              key: 'fetch',
              outputSchema: HOSTS,
              bindings: [{ to: 'site', from: '$params', path: 'site' }],
            }),
            worker({ bindings: [{ to: 'hosts', from: 'fetch', path: 'hosts' }] }),
            { kind: 'approval', description: 'Go on?' },
          ],
          SITE,
        ),
      ),
    ).toEqual([]);
  });

  it('refuses $params without parameters, or a path the schema rules out', () => {
    expect(
      procedureTemplateProblems(
        template([worker({ bindings: [{ to: 'site', from: '$params', path: 'site' }] })]),
      ),
    ).toEqual([
      'step "step-1": bindings[0]: takes from $params, but the Procedure declares no parameters',
    ]);
    const problems = procedureTemplateProblems(
      template([worker({ bindings: [{ to: 'x', from: '$params', path: 'nowhere' }] })], SITE),
    );
    expect(problems).toEqual([
      'step "step-1": bindings[0]: path "nowhere": the parameters schema does not declare "nowhere" in the parameters',
    ]);
  });

  it('says every problem in one go — the making’s and the plan’s — a binding by its place in the Procedure step', () => {
    expect(
      procedureTemplateProblems(
        template(
          [
            worker({
              key: 'scan',
              outputSchema: HOSTS,
              bindings: [
                { to: 'site', from: '$params', path: 'site' },
                { to: 'zone', from: '$params', path: 'zone' },
              ],
            }),
            worker({
              key: 'apply-20',
              bindings: [
                { to: 'site', from: '$params', path: 'site' },
                { to: 'hosts', from: 'scan', path: 'hosts' },
                { to: 'more', from: '$params', path: 'hosts' },
                { to: 'hosts', from: 'missing', path: 'hosts' },
              ],
            }),
          ],
          SITE,
        ),
      ),
    ).toEqual([
      'step "scan": bindings[1]: path "zone": the parameters schema does not declare "zone" in the parameters',
      'the plan it makes: step "apply-20": bindings[3]: takes from step "missing", which is not in the plan',
      'the plan it makes: step "apply-20": bindings[3]: puts its value at "hosts", where bindings[1] puts its own at "hosts"',
    ]);
    // No step at all: the making's problem alone, not the plan's restatement of it.
    expect(procedureTemplateProblems(template([{ kind: 'verify', description: 'ok' }]))).toEqual([
      "the Procedure has no step that runs a Worker or takes an action — a goal's plan has at least one",
    ]);
  });

  it('names the plan’s own problems as the plan it makes', () => {
    expect(
      procedureTemplateProblems(
        template([
          worker({ key: 'fetch', outputSchema: HOSTS }),
          worker({ dependsOn: ['missing'] }),
          worker({
            dependsOn: ['step-2'],
            bindings: [{ to: 'hosts', from: 'fetch', path: 'hosts' }],
          }),
        ]),
      ),
    ).toEqual([
      'the plan it makes: step "step-2": depends on "missing", which is not in the plan',
      `the plan it makes: step "step-3": bindings[0]: takes from step "fetch", ${NOT_WAITED}`,
    ]);
  });

  it('refuses a binding from a step that comes later, is missing or is the step itself as it did (GO19b-4)', () => {
    const takes = (from: string) =>
      worker({ key: 'apply', bindings: [{ to: 'hosts', from, path: 'hosts' }] });
    const problems = (from: string) =>
      procedureTemplateProblems(
        template([worker(), takes(from), worker({ key: 'later', outputSchema: HOSTS })]),
      );
    const where = 'the plan it makes: step "apply": bindings[0]: takes from ';
    expect(problems('later')).toEqual([`${where}step "later", ${NOT_WAITED}`]);
    expect(problems('missing')).toEqual([`${where}step "missing", which is not in the plan`]);
    expect(problems('apply')).toEqual([
      `${where}this step itself — a binding takes from a step this one depends on`,
    ]);
  });

  it('never writes out a suspected credential, whatever else is wrong with the plan', () => {
    const token = `Bearer ${FAKE}`;
    const schema = { type: 'object', properties: { text: { type: 'string' } } };
    for (const step of [
      worker({ outputSchema: schema, deliverable: { field: token } }),
      worker({ outputSchema: { ...schema, required: [token] } }),
    ]) {
      const problems = procedureTemplateProblems(template([step]));
      expect(problems).toHaveLength(1);
      expect(problems.join()).not.toContain(FAKE);
    }
  });

  it.each([
    ['worker', { input: { [TOKEN]: 1 } }, 'input already has'],
    ['operation', { params: { [TOKEN]: 1 } }, 'params already have'],
  ] as const)(
    'does not copy the draft into the problem text of a %s step (legacy 1202)',
    (kind, passed, already) => {
      const step = (bindings: unknown, fields: Record<string, unknown> = {}) =>
        ({
          ...(kind === 'worker'
            ? worker()
            : { kind, gatekeeperId: GATE, operationName: 'cert.replace' }),
          bindings,
          ...fields,
        }) as ProcedureStep;
      const made = (from: ProcedureStep): ProcedureTemplate => ({
        ...template([worker({ key: 'fetch', outputSchema: HOSTS }), from], SITE),
        pinnedOperations: [
          { stepIndex: 1, version: 4, mode: 'execute', digest: `sha256:${'ab'.repeat(32)}` },
        ],
      });
      const unquoted =
        'step "step-2": bindings[0]: its path cannot be used, and is not quoted: it carries a suspected credential';
      const site = { to: 'site', from: '$params', path: 'site' };
      const cases: [ProcedureStep, string][] = [
        [step([{ ...site, path: `Bearer ${TOKEN}` }]), unquoted],
        [step([{ ...site, path: TOKEN }]), unquoted],
        [
          step([{ ...site, to: TOKEN }], passed),
          `step "step-2": bindings[0]: the ${already} a value at "[redacted]" — take it out of the ${kind === 'worker' ? 'input' : 'params'}, or bind another field`,
        ],
        [
          step([
            { ...site, to: TOKEN },
            { ...site, to: `${TOKEN}.site` },
          ]),
          'step "step-2": bindings[1]: puts its value at "[redacted].site", where bindings[0] puts its own at "[redacted]"',
        ],
        [
          step([
            { ...site, to: TOKEN },
            { to: TOKEN, from: 'fetch', path: 'hosts' },
          ]),
          'step "step-2": bindings[0]: puts its value at "[redacted]", where the binding from step "fetch" puts its own at "[redacted]"',
        ],
        [
          step([{ ...site, path: 'region' }], { key: TOKEN }),
          'step "[redacted]": bindings[0]: path "region": the parameters schema does not declare "region" in the parameters',
        ],
      ];
      for (const [draft, problem] of cases) {
        for (const problems of [
          procedureTemplateProblems(made(draft)),
          problemsOf(() => expandProcedure(made(draft), { site: 'main' })),
        ]) {
          expect(problems[0]).toBe(problem);
          expect(problems.join()).not.toContain(FAKE);
        }
      }
      // A path the parameters may answer: what a proposal is refused for does not copy it either.
      const open = { ...made(step([{ ...site, path: `"${TOKEN}"` }])), parameters: OPEN };
      expect(problemsOf(() => expandProcedure(open, { site: 'main' }))).toEqual([
        'step "step-2": bindings[0]: selects nothing of fromProcedure.parameters',
      ]);
    },
  );

  it('does not copy the draft where a problem names a step, or part of a field (legacy 1202)', () => {
    const site = { to: 'site', from: '$params', path: 'site' };
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', `eyJzdWIiOiJ${FAKE}9`, `c2lnbmF0dXJl${FAKE}`] as const;
    const first = worker({ key: TOKEN, outputSchema: HOSTS, deliverable: { field: 'hosts' } });
    const cases: [ProcedureStep[], string][] = [
      [
        [first, worker({ bindings: [site, { to: 'site', from: TOKEN, path: 'hosts' }] })],
        'step "step-2": bindings[0]: puts its value at "site", where the binding from step "[redacted]" puts its own at "site"',
      ],
      [
        [first, worker({ deliverable: { field: 'hosts' } })],
        'Procedure step 2 says the goal\'s deliverable is its own, and so does step "[redacted]" — a goal has one',
      ],
      [
        [worker({ key: TOKEN, acceptance: [] })],
        'step "[redacted]": acceptance: this version makes no plan of a Procedure whose worker step says its own',
      ],
      [
        [worker({ key: TOKEN, input: 'all', bindings: [site] })],
        'step "[redacted]": the input must be an object when the step has bindings — a binding fills a field of it',
      ],
      [
        [
          worker({
            input: { [jwt[0]]: { [jwt[1]]: 1 } },
            bindings: [{ ...site, to: jwt.join('.') }],
          }),
        ],
        'step "step-1": bindings[0]: the input already has a value at "[redacted]" — take it out of the input, or bind another field',
      ],
      [
        [worker({ input: { a: 1 }, bindings: [{ ...site, to: `a.${TOKEN}` }] })],
        'step "step-1": bindings[0]: the input already has a value at "a" — take it out of the input, or bind another field',
      ],
    ];
    for (const [steps, problem] of cases) {
      const problems = procedureTemplateProblems(template(steps, SITE));
      expect(problems[0]).toBe(problem);
      expect(problems.join()).not.toContain(FAKE);
    }
  });

  it('still quotes a field whose name only names a secret (legacy 1202)', () => {
    expect(
      procedureTemplateProblems(
        template([worker({ bindings: [{ to: 'a', from: '$params', path: 'password' }] })], SITE),
      ),
    ).toEqual([
      'step "step-1": bindings[0]: path "password": the parameters schema does not declare "password" in the parameters',
    ]);
  });

  it('refuses a template whose plan would carry a credential or a [redacted] mark', () => {
    const [credential] = procedureTemplateProblems(
      template([worker({ input: { password: FAKE } })]),
    );
    expect(credential).toMatch(/^the plan it makes: the plan carries 1 suspected credential/);
    expect(credential).toContain('plan.steps.0.input.password');
    const [mark] = procedureTemplateProblems(template([worker({ input: { note: '[redacted]' } })]));
    expect(mark).toMatch(
      /^the plan it makes: the plan still holds, at plan\.steps\.0\.input\.note/,
    );
  });
});

describe('procedureMakesGoal (legacy 1175)', () => {
  const verify: ProcedureStep = { kind: 'verify', description: 'It is up.' };
  const approval: ProcedureStep = { kind: 'approval', description: 'An owner signs off.' };
  const operation: ProcedureStep = {
    kind: 'operation',
    gatekeeperId: GATE,
    operationName: 'cert.replace',
  };
  const taking = worker({ bindings: [{ to: 'site', from: '$params', path: 'site' }] });

  it.each([
    ['worker steps', template([worker(), worker()]), undefined],
    ['worker and verify steps', template([worker(), verify]), undefined],
    ['a worker step and a checkpoint', template([worker(), approval]), undefined],
    ['a step that takes a parameter', template([taking], SITE), { site: 'main' }],
  ])('is true for %s, which expandProcedure makes a plan of', (_name, made, parameters) => {
    expect(procedureMakesGoal(made)).toBe(true);
    expect(() => parsePlan(expandProcedure(made, parameters))).not.toThrow();
  });

  it.each([
    ['an operation step whose definition is not recorded', template([operation, worker()])],
    ['checks alone', template([verify])],
  ])('is false for one with %s, which expandProcedure refuses', (_name, made) => {
    expect(procedureMakesGoal(made)).toBe(false);
    expect(problemsOf(() => expandProcedure(made, undefined))).not.toEqual([]);
  });

  it.each([
    [
      'a verify step whose words are too long',
      [worker(), { ...verify, description: 'x'.repeat(2_001) }],
    ],
    [
      'verify steps whose words are too long together',
      [worker(), ...[1, 2].map(() => ({ ...verify, description: 'x'.repeat(1_500) }))],
    ],
    ['more worker steps than a plan takes', Array.from({ length: 51 }, () => worker())],
  ])('is false for one with %s, and nothing is thrown', (_name, steps) => {
    const made = template(steps);
    expect(procedureTemplateProblems(made)).toEqual([expect.stringContaining('Too big')]);
    expect(procedureMakesGoal(made)).toBe(false);
  });

  it('is false for one whose plan would not pass, published before that was checked', () => {
    expect(procedureMakesGoal(template([worker({ dependsOn: ['missing'] })]))).toBe(false);
    expect(procedureMakesGoal(template([worker({ input: { password: FAKE } })]))).toBe(false);
  });
});

describe('refuseProcedureParameters (S11 GO5d-2)', () => {
  it('refuses a credential or a [redacted] mark at its place under fromProcedure.parameters', () => {
    expect(() => refuseProcedureParameters(undefined)).not.toThrow();
    expect(() => refuseProcedureParameters({ site: 'main', hosts: ['a'] })).not.toThrow();
    let thrown: unknown;
    try {
      refuseProcedureParameters({ site: 'main', auth: { token: FAKE } });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TextCarriesCredentialsError);
    expect((thrown as TextCarriesCredentialsError).details).toMatchObject({
      field: 'fromProcedure.parameters.auth.token',
      suspectedSecretValues: 1,
    });
    try {
      refuseProcedureParameters({ hosts: ['a', '[redacted]'] });
      thrown = undefined;
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RedactedTextSubmittedError);
    expect((thrown as RedactedTextSubmittedError).details).toEqual({
      field: 'fromProcedure.parameters.hosts.1',
      paths: ['fromProcedure.parameters.hosts.1'],
    });
  });

  it('refuses a credential written as a parameter name (legacy 444), never echoing it', () => {
    let thrown: unknown;
    try {
      refuseProcedureParameters({ site: 'main', [`Bearer ${FAKE}`]: 'x' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TextCarriesCredentialsError);
    expect((thrown as TextCarriesCredentialsError).details).toMatchObject({
      field: 'fromProcedure.parameters.Bearer [redacted]',
      suspectedSecretValues: 1,
    });
    expect(JSON.stringify((thrown as TextCarriesCredentialsError).details)).not.toContain(FAKE);
    expect((thrown as Error).message).not.toContain(FAKE);
  });
});

describe('procedureConfirmCheck (legacy 454)', () => {
  it('names the check the verify steps without a check of their own make, by their numbers', () => {
    expect(
      procedureConfirmCheck([
        { kind: 'verify', description: 'Every host answers on 443.' },
        { kind: 'approval', description: 'An owner signs off.' },
        {
          kind: 'verify',
          description: 'The platform sees it.',
          check: {
            kind: 'observe_predicate',
            key: 'seen',
            check: {
              gatekeeperId: '00000000-0000-4000-8000-000000000001',
              operation: 'site.get',
              expect: { path: 'up', op: 'eq', value: true },
            },
          },
        },
        { kind: 'verify', description: 'The owner is happy.' },
      ] as ProcedureStep[]),
    ).toEqual({ key: PROCEDURE_CONFIRM_KEY, procedureSteps: [1, 4] });
  });

  it('is null when every verify step carries its own check, or there is none', () => {
    expect(procedureConfirmCheck([])).toBeNull();
    expect(
      procedureConfirmCheck([
        { kind: 'approval', description: 'An owner signs off.' },
      ] as ProcedureStep[]),
    ).toBeNull();
  });
});
