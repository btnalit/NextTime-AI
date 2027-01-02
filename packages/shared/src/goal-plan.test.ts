import { describe, expect, it } from 'vitest';
import { GOAL_CHECK_BASELINE_STATUS_VALUES } from './enums.js';
import {
  GoalPlanSchema,
  PLAN_HINT_ADMISSION,
  PLAN_HINT_CODE_VALUES,
  type PlanHint,
  ProposedGoalPlanSchema,
  WORKER_SPEC_FIELD_VALUES,
  WorkerSpecSchema,
  checkBaselineVerdict,
  isStepCheckMade,
  isWorkerPlanStep,
  longestApprovalWait,
  planStepKind,
  stepAcceptance,
  stepAdmissionOf,
  workerSpecFieldsOf,
} from './goal-plan.js';

const trial = {
  specDigest: 'sha256:spec',
  drafts: [
    {
      skillId: '00000000-0000-4000-8000-000000000001',
      version: 2,
      name: 'triage',
      draftDigest: 'sha256:draft',
      proposedBy: '00000000-0000-4000-8000-000000000002',
    },
  ],
};

describe('PLAN_HINT_ADMISSION (S11 GO15a)', () => {
  it('classifies every plan hint code', () => {
    expect(Object.keys(PLAN_HINT_ADMISSION).sort()).toEqual([...PLAN_HINT_CODE_VALUES].sort());
  });

  it('says only a draft Skill waits for a person; advice never stops a step', () => {
    expect(PLAN_HINT_ADMISSION.step_skill_draft).toBe('needs_approval');
    expect(PLAN_HINT_ADMISSION.step_account_not_connected).toBe('note');
    expect(PLAN_HINT_ADMISSION.step_output_contract_unused).toBe('note');
    expect(PLAN_HINT_ADMISSION.step_input_mismatch).toBe('note');
    expect(PLAN_HINT_ADMISSION.requester_confirm_only).toBe('plan');
    expect(PLAN_HINT_ADMISSION.review_only).toBe('plan');
    expect(PLAN_HINT_ADMISSION.review_and_confirm).toBe('plan');
    expect(PLAN_HINT_ADMISSION.review_input_unseen).toBe('plan');
    expect(PLAN_HINT_ADMISSION.approval_outlasts_budget).toBe('plan');
    const refused = PLAN_HINT_CODE_VALUES.filter((code) => PLAN_HINT_ADMISSION[code] === 'refused');
    expect(refused).toEqual([
      'requester_cannot_start_workers',
      'step_gate_not_held',
      'step_capability_not_held',
      'step_definition_excluded',
      'step_skill_deprecated',
      'step_model_not_offered',
      'step_model_not_allowed',
      'step_worker_unavailable',
      'step_skill_version_unavailable',
      'step_approval_no_approver',
      'step_binding_unavailable',
      'step_operation_changed',
      'step_operation_unavailable',
    ]);
    // GO19b: whom an action asks is news, never what stops its step.
    for (const code of PLAN_HINT_CODE_VALUES.filter((code) => code.startsWith('step_action_'))) {
      expect(PLAN_HINT_ADMISSION[code], code).toBe('note');
    }
    expect(PLAN_HINT_ADMISSION.approval_unseen_binding).toBe('note');
  });
});

describe('stepAdmissionOf (S11 GO15a)', () => {
  it('runs a step with no hint, or only advice about it', () => {
    expect(stepAdmissionOf([], 'a')).toEqual({ verdict: 'run' });
    const advice: PlanHint[] = [
      { code: 'requester_confirm_only', message: 'm' },
      { code: 'review_only', message: 'm' },
      { code: 'review_and_confirm', message: 'm' },
      { code: 'review_input_unseen', message: 'm', stepKey: 'a' },
      { code: 'step_input_mismatch', message: 'm', stepKey: 'a' },
      { code: 'step_account_not_connected', message: 'm', stepKey: 'a', gatekeeperIds: [] },
      { code: 'step_model_not_allowed', message: 'm', stepKey: 'b', model: 'x' },
    ];
    expect(stepAdmissionOf(advice, 'a')).toEqual({ verdict: 'run' });
  });

  it('waits for an approval only when a trial of the draft can be approved', () => {
    const approvable: PlanHint = { code: 'step_skill_draft', message: 'm', stepKey: 'a', trial };
    expect(stepAdmissionOf([approvable], 'a')).toEqual({
      verdict: 'needs_approval',
      hints: [approvable],
    });
    const none: PlanHint = { code: 'step_skill_draft', message: 'm', stepKey: 'a' };
    expect(stepAdmissionOf([none], 'a')).toEqual({ verdict: 'refused', hints: [none] });
  });

  it('refuses when any stopping hint refuses, and lists every stopping hint of the step', () => {
    const draft: PlanHint = { code: 'step_skill_draft', message: 'm', stepKey: 'a', trial };
    const model: PlanHint = { code: 'step_model_not_allowed', message: 'm', stepKey: 'a' };
    expect(stepAdmissionOf([draft, model], 'a')).toEqual({
      verdict: 'refused',
      hints: [draft, model],
    });
  });

  it('refuses every step when the requester cannot start Workers at all', () => {
    const requester: PlanHint = { code: 'requester_cannot_start_workers', message: 'm' };
    expect(stepAdmissionOf([requester], 'any')).toEqual({
      verdict: 'refused',
      hints: [requester],
    });
  });
});

describe('WORKER_SPEC_FIELD_VALUES (S11 GO16a)', () => {
  it('names every field a WorkerSpec may set', () => {
    expect([...WORKER_SPEC_FIELD_VALUES].sort()).toEqual(
      Object.keys(WorkerSpecSchema.shape).sort(),
    );
  });

  it('lists what a WorkerSpec sets in that order, whatever order it was written in', () => {
    const spec = WorkerSpecSchema.parse({ model: 'm', tokenBudget: 10, instructions: 'do it' });
    expect(workerSpecFieldsOf(spec)).toEqual(['instructions', 'model', 'tokenBudget']);
  });
});

describe('the kinds of a plan step (GO19)', () => {
  const GATE = '00000000-0000-4000-8000-000000000003';
  const work = { key: 'fetch', worker: { definitionId: trial.drafts[0]?.skillId, version: 1 } };
  const go = {
    key: 'go',
    kind: 'approval',
    prompt: 'Go on?',
    approver: { kind: 'requester' },
    dependsOn: ['fetch'],
  };
  const act = {
    key: 'act',
    kind: 'operation',
    operation: { gatekeeperId: GATE, name: 'cert.replace', digest: 'sha256:op' },
    params: { host: 'web-1' },
    bindings: [{ to: 'serial', from: 'fetch', path: 'serial' }],
    dependsOn: ['go'],
    maxAttempts: 2,
    reconcile: {
      check: { gatekeeperId: GATE, operation: 'cert.get', params: { host: 'web-1' } },
    },
    acceptance: [
      { key: 'gone', kind: 'observe_absent', check: { gatekeeperId: GATE, operation: 'cert.get' } },
    ],
  };
  const reads = (...steps: unknown[]) => GoalPlanSchema.safeParse({ steps });

  it('reads a stored plan of every kind as it was written; an entry that says no kind is a worker step', () => {
    const plan = GoalPlanSchema.parse({ steps: [work, go, act] });
    expect(plan.steps).toEqual([work, go, act]);
    expect(plan.steps.map(planStepKind)).toEqual(['worker', 'approval', 'operation']);
    expect(plan.steps.map(isWorkerPlanStep)).toEqual([true, false, false]);
    expect(plan.steps.map((step) => stepAcceptance(step).length)).toEqual([0, 0, 1]);
  });

  it('holds each kind to its own fields', () => {
    expect(reads({ ...go, worker: work.worker }).success).toBe(false);
    expect(reads({ ...act, outputSchema: { type: 'object' } }).success).toBe(false);
    expect(reads({ ...act, filesFrom: ['fetch'] }).success).toBe(false);
    expect(reads({ ...work, prompt: 'Go on?' }).success).toBe(false);
    expect(reads({ ...work, kind: 'verify' }).success).toBe(false);
    // A checkpoint asks something, of someone, for five minutes to seven days.
    expect(reads({ ...go, prompt: '  ' }).success).toBe(false);
    expect(reads({ ...go, approver: undefined }).success).toBe(false);
    expect(reads({ ...go, approver: { kind: 'gate', gatekeeperId: GATE } }).success).toBe(true);
    expect(reads({ ...go, timeoutSeconds: 299 }).success).toBe(false);
    expect(reads({ ...go, timeoutSeconds: 7 * 24 * 3600 }).success).toBe(true);
    expect(reads({ ...go, timeoutSeconds: 7 * 24 * 3600 + 1 }).success).toBe(false);
  });

  it('a plan being written takes the three of them, an action with or without its definition', () => {
    const writes = (...steps: unknown[]) => ProposedGoalPlanSchema.safeParse({ steps }).success;
    expect(writes(work)).toBe(true);
    expect(writes({ ...work, kind: 'worker' })).toBe(true);
    expect(writes(work, go)).toBe(true);
    const { gatekeeperId, name, digest } = act.operation;
    expect(writes(work, { ...act, operation: { gatekeeperId, name, digest } })).toBe(true);
    expect(writes(work, { ...act, operation: { gatekeeperId, name } })).toBe(true);
    // It names a step's fields and no other's, as a stored one does.
    expect(writes({ ...act, input: { task: 'restart it' } })).toBe(false);
    expect(writes({ ...act, kind: 'verify' })).toBe(false);
  });
});

describe("an acceptance check's intent (RS2)", () => {
  const GATE = '00000000-0000-4000-8000-000000000003';
  const work = { key: 'fetch', worker: { definitionId: GATE, version: 1 } };
  const observed = {
    key: 'up',
    kind: 'observe_predicate',
    check: {
      gatekeeperId: GATE,
      operation: 'svc.status',
      expect: { path: 'state', op: 'eq', value: 'running' },
    },
  };
  const absent = {
    key: 'gone',
    kind: 'observe_absent',
    check: { gatekeeperId: GATE, operation: 'svc.status' },
  };
  const fact = {
    key: 'known',
    kind: 'fact_predicate',
    fact: {
      linkType: 'runs_on',
      source: { objectType: 'Service', identity: { name: 'web' } },
      target: { objectId: GATE },
    },
  };
  const confirm = { key: 'ok', kind: 'requester_confirm', prompt: 'Is it up?' };

  it("reads what a stored plan's own check says of the time before the work, and nowhere else", () => {
    const acceptance = [
      { ...observed, intent: 'hold' },
      { ...fact, intent: 'change' },
      absent,
      confirm,
    ];
    expect(GoalPlanSchema.parse({ steps: [work], acceptance }).acceptance).toEqual(acceptance);
    const reads = (check: object, step: object = work) =>
      GoalPlanSchema.safeParse({ steps: [step], acceptance: [check] }).success;
    expect(reads({ ...observed, intent: 'keep' })).toBe(false);
    expect(reads({ ...absent, intent: 'change' })).toBe(false);
    expect(reads({ ...confirm, intent: 'hold' })).toBe(false);
    expect(reads(confirm, { ...work, acceptance: [observed] })).toBe(true);
    expect(reads(confirm, { ...work, acceptance: [{ ...observed, intent: 'hold' }] })).toBe(false);
  });

  it('a plan being written may say one on the same checks, and only there', () => {
    const writes = (acceptance: object[], step: object = work) =>
      ProposedGoalPlanSchema.safeParse({ steps: [step], acceptance }).success;
    expect(writes([observed, fact, absent, confirm])).toBe(true);
    for (const intent of ['change', 'hold']) {
      expect(writes([{ ...observed, intent }])).toBe(true);
      expect(writes([{ ...fact, intent }])).toBe(true);
      expect(writes([{ ...absent, intent }])).toBe(false);
      expect(writes([{ ...confirm, intent }])).toBe(false);
      expect(writes([confirm], { ...work, acceptance: [{ ...observed, intent }] })).toBe(false);
    }
    expect(writes([{ ...observed, intent: 'keep' }])).toBe(false);
  });

  it('what was seen before the work is as expected by what the check says of it', () => {
    const verdicts = (intent: 'change' | 'hold') =>
      GOAL_CHECK_BASELINE_STATUS_VALUES.map((status) => [
        status,
        checkBaselineVerdict(intent, status),
      ]);
    expect(verdicts('change')).toEqual([
      ['pending', 'pending'],
      ['satisfied', 'not_as_expected'],
      ['unsatisfied', 'as_expected'],
      ['unavailable', 'not_seen'],
      ['superseded', 'pending'],
    ]);
    expect(verdicts('hold')).toEqual([
      ['pending', 'pending'],
      ['satisfied', 'as_expected'],
      ['unsatisfied', 'not_as_expected'],
      ['unavailable', 'not_seen'],
      ['superseded', 'pending'],
    ]);
  });
});

describe('how long the checkpoints of a plan can wait (GO19a)', () => {
  const HOUR = 3600;
  const ask = (key: string, timeoutSeconds: number | undefined, ...dependsOn: string[]) => ({
    key,
    kind: 'approval' as const,
    prompt: 'go on?',
    approver: { kind: 'requester' as const },
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    dependsOn,
  });
  const work = (key: string, ...dependsOn: string[]) => ({
    key,
    worker: { definitionId: '00000000-0000-4000-8000-000000000003', version: 1 },
    dependsOn,
  });
  const wait = (steps: Parameters<typeof longestApprovalWait>[0], ...keys: string[]) =>
    longestApprovalWait(steps, new Set(keys));

  it('adds up those one after another and not those side by side', () => {
    const line = [ask('a', HOUR), work('w', 'a'), ask('b', 2 * HOUR, 'w')];
    expect(wait(line, 'a', 'b')).toBe(3 * HOUR);
    expect(wait([ask('a', HOUR), ask('b', 2 * HOUR), work('w', 'a', 'b')], 'a', 'b')).toBe(
      2 * HOUR,
    );
  });

  it('counts only those still to ask, and a day for one that says nothing', () => {
    expect(wait([ask('a', HOUR), ask('b', undefined, 'a')], 'b')).toBe(24 * HOUR);
    expect(wait([ask('a', HOUR), work('w', 'a')])).toBe(0);
    expect(wait([])).toBe(0);
  });

  it('counts one that waits already for what it has left', () => {
    const line = [ask('a', 8 * HOUR), work('w', 'a'), ask('b', 2 * HOUR, 'w')];
    const left = new Map([['a', HOUR]]);
    expect(longestApprovalWait(line, new Set(['b']), left)).toBe(3 * HOUR);
    expect(longestApprovalWait(line, new Set(), left)).toBe(HOUR);
    // Asked already, whatever is still to be answered.
    expect(longestApprovalWait(line, new Set(['a', 'b']), left)).toBe(3 * HOUR);
    expect(longestApprovalWait(line, new Set(['a', 'b']))).toBe(10 * HOUR);
  });

  it('counts an action somebody has to approve for a day, or for what its request has left (GO19b)', () => {
    const act = (key: string, ...dependsOn: string[]) =>
      ({
        key,
        kind: 'operation',
        operation: { gatekeeperId: '00000000-0000-4000-8000-000000000004', name: 'restart' },
        dependsOn,
      }) as const;
    const line = [ask('a', HOUR), act('x', 'a'), act('y', 'x')];
    const asked = (approve: string[], waiting?: ReadonlyMap<string, number>) =>
      longestApprovalWait(line, new Set(['a']), waiting, new Set(approve));
    expect(asked([])).toBe(HOUR);
    expect(asked(['x'])).toBe(25 * HOUR);
    expect(asked(['x', 'y'])).toBe(49 * HOUR);
    expect(asked(['x'], new Map([['x', 2 * HOUR]]))).toBe(3 * HOUR);
    // The two lists go by what a step is: an action is none to ask, a checkpoint none to approve.
    expect(longestApprovalWait(line, new Set(['x', 'y']), undefined, new Set(['a']))).toBe(0);
  });

  it('ends on a plan whose steps wait for each other or for one that is not there', () => {
    expect(wait([ask('a', HOUR, 'b'), ask('b', HOUR, 'a')], 'a', 'b')).toBe(2 * HOUR);
    expect(wait([ask('a', HOUR, 'gone')], 'a')).toBe(HOUR);
  });
});

describe("a plan's deliverable (A3)", () => {
  const work = {
    key: 'report',
    worker: { definitionId: '00000000-0000-4000-8000-000000000003', version: 1 },
    outputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  };
  const deliverable = { step: 'report', field: 'text' };

  it.each([
    ['stored', GoalPlanSchema],
    ['being written', ProposedGoalPlanSchema],
  ])('a plan %s names the step and field it hands its requester, or none', (_name, schema) => {
    const plan = { steps: [work], deliverable };
    expect(schema.parse(plan)).toEqual(plan);
    const reads = (said: unknown) => schema.safeParse({ steps: [work], deliverable: said }).success;
    expect(reads(undefined)).toBe(true);
    for (const said of [
      'report',
      [deliverable],
      { step: 'report' },
      { ...deliverable, field: '' },
      { ...deliverable, step: 'no such key' },
      { ...deliverable, title: 'Report' },
    ]) {
      expect(reads(said)).toBe(false);
    }
  });
});

describe('a check of a Worker step that compares readings (OC-0)', () => {
  const GATE = '00000000-0000-4000-8000-000000000003';
  const work = { key: 'fetch', worker: { definitionId: GATE, version: 1 } };
  const predicate = {
    key: 'up',
    kind: 'observe_predicate',
    check: {
      gatekeeperId: GATE,
      operation: 'svc.status',
      expect: { path: 'state', op: 'eq', value: 'running' },
    },
  };
  const compare = {
    key: 'as_reported',
    kind: 'observe_compare',
    reading: { path: 'services[].name' },
    observe: { gatekeeperId: GATE, operation: 'svc.list', params: { host: 'web-1' }, path: 'data' },
    relation: 'same_set',
  };
  const stored = (step: object, acceptance?: object[]) =>
    GoalPlanSchema.safeParse({ steps: [step], ...(acceptance ? { acceptance } : {}) });

  it("reads what a stored plan's Worker step holds of one, as it was written, among its other checks", () => {
    const { params: _params, ...bare } = compare.observe;
    const acceptance = [
      predicate,
      compare,
      { ...compare, key: 'same_state', observe: bare, relation: 'equals' },
    ];
    const plan = GoalPlanSchema.parse({ steps: [{ ...work, acceptance }] });
    expect(plan.steps).toEqual([{ ...work, acceptance }]);
    const [step] = plan.steps;
    if (!step) throw new Error('no step');
    expect(stepAcceptance(step).map(isStepCheckMade)).toEqual([true, false, false]);
  });

  it('holds it to its own fields, each of them said', () => {
    const reads = (check: object) => stored({ ...work, acceptance: [check] }).success;
    expect(reads(compare)).toBe(true);
    for (const field of ['key', 'reading', 'observe', 'relation'] as const) {
      const { [field]: _dropped, ...rest } = compare;
      expect(reads(rest), field).toBe(false);
    }
    const { path: _path, ...pathless } = compare.observe;
    expect(reads({ ...compare, observe: pathless })).toBe(false);
    expect(reads({ ...compare, reading: {} })).toBe(false);
    expect(reads({ ...compare, reading: { path: ' ' } })).toBe(false);
    expect(reads({ ...compare, observe: { ...compare.observe, path: '' } })).toBe(false);
    expect(reads({ ...compare, relation: 'within' })).toBe(false);
    expect(reads({ ...compare, within: 5 })).toBe(false);
    expect(reads({ ...compare, intent: 'hold' })).toBe(false);
    expect(reads({ ...compare, reading: { ...compare.reading, step: 'fetch' } })).toBe(false);
    expect(reads({ ...compare, observe: { ...compare.observe, expect: predicate } })).toBe(false);
  });

  it("no other place of a stored plan holds one: not the goal's own checks, an operation step's, or a check's inside", () => {
    expect(stored(work, [compare]).success).toBe(false);
    const operation = {
      key: 'act',
      kind: 'operation',
      operation: { gatekeeperId: GATE, name: 'svc.restart', digest: 'sha256:op' },
    };
    expect(stored({ ...operation, acceptance: [predicate] }).success).toBe(true);
    expect(stored({ ...operation, acceptance: [compare] }).success).toBe(false);
  });

  it('a plan being written does not take one, and still takes the checks it took', () => {
    const writes = (step: object, acceptance?: object[]) =>
      ProposedGoalPlanSchema.safeParse({ steps: [step], ...(acceptance ? { acceptance } : {}) })
        .success;
    expect(writes({ ...work, acceptance: [predicate] })).toBe(true);
    expect(writes({ ...work, acceptance: [compare] })).toBe(false);
    expect(writes({ ...work, kind: 'worker', acceptance: [predicate, compare] })).toBe(false);
    expect(writes(work, [compare])).toBe(false);
  });
});
