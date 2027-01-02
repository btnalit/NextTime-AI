import { randomUUID } from 'node:crypto';
import type { OutputSchema, ProcedureStep } from '@nexttime/shared';
import { describe, expect, it, vi } from 'vitest';
import type { PinnedOperation } from '../worker/index.js';
import {
  type ProcedureTemplate,
  expandProcedure,
  procedureMakesGoal,
  procedureTemplateProblems,
} from './from-procedure.js';
import { GoalPlanValidationError, parsePlan } from './plan.js';

/**
 * GO19b-3: the plan made of a Procedure's `operation` and `approval` steps, once they are open
 * (`open-procedure-steps.ts` keeps them closed until GO19b-4, which takes this mock out with it). That
 * they are closed now is `from-procedure.test.ts`'s.
 */
vi.mock('./open-procedure-steps.js', () => ({ procedureStepIsOpen: () => true }));

/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
const DEF = randomUUID();
const GATE = randomUUID();
const DIGEST = `sha256:${'ab'.repeat(32)}`;
const WORKER_REF = { definitionId: DEF, version: 1 };

const SITE: OutputSchema = {
  type: 'object',
  properties: { site: { type: 'string', minLength: 1 } },
  required: ['site'],
  additionalProperties: false,
};
const HOSTS: OutputSchema = {
  type: 'object',
  properties: { hosts: { type: 'array', items: { type: 'string' } } },
};

const worker = (fields: Record<string, unknown> = {}) =>
  ({ kind: 'worker', ...WORKER_REF, ...fields }) as ProcedureStep;
const operation = (fields: Record<string, unknown> = {}) =>
  ({
    kind: 'operation',
    gatekeeperId: GATE,
    operationName: 'cert.replace',
    ...fields,
  }) as ProcedureStep;
const approval = (fields: Record<string, unknown> = {}) =>
  ({ kind: 'approval', description: 'Is the new chain right?', ...fields }) as ProcedureStep;
const verify: ProcedureStep = { kind: 'verify', description: 'It is up.' };
const look = {
  gatekeeperId: GATE,
  operation: 'cert.get',
  params: { host: 'web-1' },
  expect: { path: 'state', op: 'eq', value: 'new' },
};

/** A published version, each of its operation steps pinned — as `pin` says, when it says. */
function template(
  steps: readonly ProcedureStep[],
  parameters: OutputSchema | null = null,
  pin: Partial<PinnedOperation> | null = {},
): ProcedureTemplate {
  const pins = steps.flatMap((step, stepIndex) =>
    step.kind === 'operation' && pin !== null
      ? [{ stepIndex, version: 4, mode: 'execute' as const, digest: DIGEST, ...pin }]
      : [],
  );
  return {
    id: randomUUID(),
    version: 3,
    name: 'renew',
    steps,
    parameters,
    pinnedOperations: pins.length > 0 ? pins : null,
  };
}

function problemsOf(fn: () => unknown): readonly string[] {
  try {
    fn();
  } catch (err) {
    if (err instanceof GoalPlanValidationError) return err.problems;
    throw err;
  }
  throw new Error('expected a GoalPlanValidationError');
}

describe('a plan made of operation and approval steps (GO19b-3)', () => {
  it('runs them one after another, in the order of the Procedure, each by its place', () => {
    const made = template([
      worker(),
      approval(),
      verify,
      operation({ params: { host: 'web-1' } }),
      worker(),
    ]);
    const plan = expandProcedure(made, undefined);
    expect(plan).toEqual({
      steps: [
        { key: 'step-1', worker: WORKER_REF },
        {
          key: 'step-2',
          kind: 'approval',
          prompt: 'Is the new chain right?',
          approver: { kind: 'requester' },
          dependsOn: ['step-1'],
        },
        {
          key: 'step-4',
          kind: 'operation',
          operation: { gatekeeperId: GATE, name: 'cert.replace', digest: DIGEST },
          params: { host: 'web-1' },
          dependsOn: ['step-2'],
        },
        { key: 'step-5', worker: WORKER_REF, dependsOn: ['step-4'] },
      ],
      acceptance: [expect.objectContaining({ prompt: 'It is up.' })],
    });
    expect(() => parsePlan(plan)).not.toThrow();
    expect(procedureTemplateProblems(made)).toEqual([]);
    expect(procedureMakesGoal(made)).toBe(true);
  });

  it('keeps what each says of its plan step', () => {
    const acceptance = [
      {
        kind: 'observe_predicate',
        key: 'served',
        check: look,
      },
    ];
    const reconcile = { check: look };
    const approver = { kind: 'gate', gatekeeperId: GATE };
    const plan = expandProcedure(
      template([
        worker({ key: 'scan' }),
        operation({ key: 'replace', dependsOn: [], maxAttempts: 2, reconcile, acceptance }),
        approval({ key: 'seen', dependsOn: ['scan'], approver, timeoutSeconds: 7200 }),
      ]),
      undefined,
    ) as { steps: unknown[] };
    expect(plan.steps.slice(1)).toEqual([
      {
        key: 'replace',
        kind: 'operation',
        operation: { gatekeeperId: GATE, name: 'cert.replace', digest: DIGEST },
        dependsOn: [],
        maxAttempts: 2,
        reconcile,
        acceptance,
      },
      {
        key: 'seen',
        kind: 'approval',
        prompt: 'Is the new chain right?',
        approver,
        dependsOn: ['scan'],
        timeoutSeconds: 7200,
      },
    ]);
    expect(() => parsePlan(plan)).not.toThrow();
  });

  it('calls in each the definition recorded for that step', () => {
    const made = template([worker(), operation(), operation({ operationName: 'cert.reload' })]);
    const other = `sha256:${'cd'.repeat(32)}`;
    const pinnedOperations = made.pinnedOperations?.map((pin) =>
      pin.stepIndex === 2 ? { ...pin, digest: other } : pin,
    );
    const plan = expandProcedure(
      { ...made, pinnedOperations: pinnedOperations?.reverse() ?? null },
      undefined,
    );
    expect(plan).toMatchObject({
      steps: [
        {},
        { operation: { name: 'cert.replace', digest: DIGEST } },
        { operation: { name: 'cert.reload', digest: other } },
      ],
    });
  });

  it('a step that takes from one before a checkpoint waits for the checkpoint too, unless it says otherwise (GO19b-4)', () => {
    const bindings = [{ to: 'host', from: 'scan', path: 'hosts[0]' }];
    const dependsOn = (fields: Record<string, unknown>, act = operation) => {
      const made = template([
        worker({ key: 'scan', outputSchema: HOSTS }),
        approval({ key: 'seen' }),
        act({ bindings, ...fields }),
      ]);
      expect(procedureTemplateProblems(made)).toEqual([]);
      const plan = expandProcedure(made, undefined) as { steps: { dependsOn?: string[] }[] };
      return plan.steps[2]?.dependsOn;
    };
    expect(dependsOn({})).toEqual(['seen', 'scan']);
    expect(dependsOn({}, worker)).toEqual(['seen', 'scan']);
    expect(dependsOn({ dependsOn: ['scan'] })).toEqual(['scan']);
  });

  it('fills params from the parameters, and keeps what comes from an earlier step a binding', () => {
    const made = template(
      [
        worker({ key: 'scan', outputSchema: HOSTS }),
        operation({
          params: { mode: 'safe' },
          bindings: [
            { to: 'site', from: '$params', path: 'site' },
            { to: 'host', from: 'scan', path: 'hosts[0]' },
          ],
        }),
      ],
      SITE,
    );
    const plan = expandProcedure(made, { site: 'main' }) as { steps: unknown[] };
    expect(plan.steps[1]).toMatchObject({
      params: { mode: 'safe', site: 'main' },
      bindings: [{ to: 'host', from: 'scan', path: 'hosts[0]' }],
    });
    expect(() => parsePlan(plan)).not.toThrow();
    expect(procedureTemplateProblems(made)).toEqual([]);
  });

  it('says what is wrong with a binding by its place in the Procedure step, and with its params by name', () => {
    const made = template(
      [
        worker({ key: 'scan', outputSchema: HOSTS }),
        operation({
          params: { site: 'main' },
          bindings: [
            { to: 'site', from: '$params', path: 'site' },
            { to: 'host', from: 'gone', path: 'hosts' },
          ],
        }),
      ],
      SITE,
    );
    expect(procedureTemplateProblems(made)).toEqual([
      'step "step-2": bindings[0]: the params already have a value at "site" — take it out of the params, or bind another field',
      'the plan it makes: step "step-2": bindings[1]: takes from step "gone", which is not in the plan',
    ]);
  });

  it('refuses params that carry a credential, and takes the digest for none', () => {
    expect(
      procedureTemplateProblems(template([operation({ params: { password: FAKE } })])),
    ).toEqual([expect.stringContaining('plan.steps.0.params.password')]);
    expect(procedureTemplateProblems(template([operation()]))).toEqual([]);
  });

  it('is a goal of an operation step alone, and none of checkpoints and checks alone', () => {
    expect(procedureMakesGoal(template([operation()]))).toBe(true);
    const none = template([approval({ key: 'seen' }), verify]);
    expect(procedureMakesGoal(none)).toBe(false);
    expect(problemsOf(() => expandProcedure(none, undefined))).toEqual([
      "the Procedure has no worker step — a goal's plan runs at least one Worker",
    ]);
  });
});

describe('an operation step that cannot be one of a plan (GO19b-3)', () => {
  const unpinned =
    'Procedure step 2 calls "cert.replace", and this version of the Procedure does not record which definition of it — publish a new version of the Procedure';
  const observes =
    'Procedure step 2 calls "cert.replace", which is observe-class — an operation step acts; what only looks is the check of a verify step, or a worker step\'s';

  it.each([
    ['published before its definition was recorded', null, unpinned],
    ['of an Operation that only looks', { mode: 'observe' as const }, observes],
  ])('%s: no goal is made, and it says why', (_name, pin, problem) => {
    const made = template([worker(), operation()], null, pin);
    expect(problemsOf(() => expandProcedure(made, undefined))).toEqual([problem]);
    expect(procedureMakesGoal(made)).toBe(false);
  });

  it('published while its definition could not be read: told to correct the Operation, not only the Procedure (GO19b-4)', () => {
    const made = template([operation(), operation({ operationName: 'cert.reload' })]);
    const pinnedOperations = made.pinnedOperations?.slice(0, 1) ?? null;
    expect(problemsOf(() => expandProcedure({ ...made, pinnedOperations }, undefined))).toEqual([
      'Procedure step 2 calls "cert.reload", and this version of the Procedure records no definition of it, since the published one could not be read — publish a corrected definition of the Operation, then a new version of the Procedure',
    ]);
  });

  it.each([
    ['published before its definition was recorded', null],
    ['of an Operation that only looks', { mode: 'observe' as const }],
  ])('%s: its name is shown as every read shows it (GO19b-4)', (_name, pin) => {
    const operationName = `cert.replace Bearer ${FAKE}`;
    const made = template([operation({ operationName })], null, pin);
    const [problem, ...more] = problemsOf(() => expandProcedure(made, undefined));
    expect(more).toEqual([]);
    expect(problem).toMatch(/^Procedure step 1 calls "cert\.replace /);
    expect(problem).not.toContain(FAKE);
  });

  it('is still published for following by hand, unless it says something of the plan', () => {
    const pin = { mode: 'observe' as const };
    const parameters = SITE;
    expect(procedureTemplateProblems(template([worker(), operation()], parameters, pin))).toEqual(
      [],
    );
    expect(
      procedureTemplateProblems(template([worker(), operation({ maxAttempts: 2 })], null, pin)),
    ).toEqual([observes]);
  });
});
