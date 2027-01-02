import { MAX_DECLARED_TOKEN_BUDGET, PredicateSchema } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_STEP,
  EMPTY_WORKER_DEFINITION_FORM,
  type ProcedureStepForm,
  WORKER_TOKEN_BUDGET_PRESETS,
  cappedTokenBudget,
  fieldErrorsFromIssues,
  issueMessage,
  opsRunnerTemplateForm,
  parseJsonObject,
  parseMarkdownBlocks,
  procedureContentFromForm,
  procedureDefaultWaits,
  procedurePlanKeys,
  procedureStepFromWire,
  skillContentFromForm,
  skillNamePublishWarning,
  splitList,
  validateProcedure,
  validateSkill,
  validateWorkerDefinition,
  withPlanKeyRenamed,
  withPlanKeysKept,
  workerContractOf,
  workerDefinitionContentFromForm,
  workerDefinitionFormFromWire,
} from './catalog.js';
import type { Translate } from './i18n.js';

/** `parseJsonObject` is a pure helper (not a component) that takes `t` from its caller. */
const zhT: Translate = (zh) => zh;

describe('skill form → propose_skill{skill}', () => {
  it('builds the SKILL content and omits `applicable` when both lists are empty', () => {
    expect(
      skillContentFromForm({
        name: ' restart-web ',
        description: 'Restarts web.',
        markdown: '# Steps\n1. go',
        gateKinds: '',
        objectTypes: '',
      }),
    ).toEqual({ name: 'restart-web', description: 'Restarts web.', markdown: '# Steps\n1. go' });
    expect(
      skillContentFromForm({
        name: 'x',
        description: 'y',
        markdown: 'z',
        gateKinds: 'http, ssh',
        objectTypes: 'Container\nHost',
      }).applicable,
    ).toEqual({ gateKinds: ['http', 'ssh'], objectTypes: ['Container', 'Host'] });
  });

  it('validates against ProposeSkillContentSchema with field-level errors', () => {
    const invalid = validateSkill(
      {
        name: '',
        description: 'd',
        markdown: '',
        gateKinds: '',
        objectTypes: '',
      },
      zhT,
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(Object.keys(invalid.errors).sort()).toEqual(['markdown', 'name']);
      // zod's default English never reaches the field (console audit P1-1 follow-up).
      expect(invalid.errors.name).toBe('必填');
    }
    const valid = validateSkill(
      {
        name: 'a',
        description: 'b',
        markdown: 'c',
        gateKinds: '',
        objectTypes: '',
      },
      zhT,
    );
    expect(valid.ok).toBe(true);
  });

  it('warns about the publish-time pi name rule without blocking the draft', () => {
    expect(skillNamePublishWarning('Restart Web', zhT)).toMatch(/小写字母/);
    expect(skillNamePublishWarning('restart-web', zhT)).toBeUndefined();
    expect(skillNamePublishWarning('', zhT)).toBeUndefined();
  });
});

describe('procedure form → propose_procedure{procedure}', () => {
  it('serializes each step with only its kind’s fields and validates the discriminated union', () => {
    const form = {
      name: 'Deploy',
      description: 'Deploy web',
      steps: [
        {
          ...EMPTY_STEP,
          kind: 'operation' as const,
          gatekeeperId: 'gk-1',
          operationName: 'restart',
        },
        {
          ...EMPTY_STEP,
          kind: 'worker' as const,
          definitionId: 'wd-1',
          version: '2',
          description: 'run',
        },
        { ...EMPTY_STEP, kind: 'approval' as const, description: 'ops signs off' },
        { ...EMPTY_STEP, kind: 'verify' as const, description: 'health ok' },
      ],
    };
    expect(procedureContentFromForm(form)).toEqual({
      name: 'Deploy',
      description: 'Deploy web',
      steps: [
        { kind: 'operation', gatekeeperId: 'gk-1', operationName: 'restart' },
        { kind: 'worker', definitionId: 'wd-1', version: 2, description: 'run' },
        { kind: 'approval', description: 'ops signs off' },
        { kind: 'verify', description: 'health ok' },
      ],
    });
    expect(validateProcedure(form, zhT).ok).toBe(true);
    const invalid = validateProcedure(
      {
        ...form,
        steps: [{ ...EMPTY_STEP, kind: 'approval', description: '' }],
      },
      zhT,
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(Object.keys(invalid.errors)).toEqual(['steps.0.description']);
  });

  it('reads a wire step back into the form leniently', () => {
    expect(procedureStepFromWire({ kind: 'worker', definitionId: 'wd', version: 3 })).toMatchObject(
      {
        kind: 'worker',
        definitionId: 'wd',
        version: '3',
      },
    );
    expect(procedureStepFromWire({ kind: 'bogus' }).kind).toBe('approval');
  });

  it('A3: a worker step’s deliverable goes back as read', () => {
    const step = {
      kind: 'worker',
      definitionId: 'wd',
      version: 3,
      outputSchema: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
      },
      deliverable: { field: 'report' },
    };
    const form = { name: 'p', description: 'd', steps: [procedureStepFromWire(step)] };
    expect(procedureContentFromForm(form).steps).toEqual([step]);
    expect(validateProcedure(form, zhT).ok).toBe(true);
    // One the schema refuses is said on the step, not dropped.
    const wrong = { ...step, deliverable: { field: '' } };
    const refused = validateProcedure({ ...form, steps: [procedureStepFromWire(wrong)] }, zhT);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(Object.keys(refused.errors)).toContain('steps.0.deliverable.field');
  });

  it('GO19b: what an action or a checkpoint says of its plan step goes back as read', () => {
    const steps = [
      {
        kind: 'operation',
        gatekeeperId: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10',
        operationName: 'svc.restart',
        key: 'restart',
        dependsOn: ['ask'],
        params: { site: 'east' },
        bindings: [{ to: 'host', from: '$params', path: 'host' }],
        // No field of the form's own: kept as it came.
        reconcile: {
          check: {
            gatekeeperId: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10',
            operation: 'svc.status',
            expect: { path: 'state', op: 'eq', value: 'up' },
          },
        },
        maxAttempts: 2,
      },
      {
        kind: 'approval',
        description: 'Go on?',
        key: 'ask',
        dependsOn: [],
        approver: {
          kind: 'gate',
          gatekeeperId: '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10',
        },
        timeoutSeconds: 3600,
      },
      {
        kind: 'approval',
        description: 'The requester decides, for as long as the platform gives.',
      },
    ];
    const form = { name: 'p', description: 'd', steps: steps.map(procedureStepFromWire) };
    expect(procedureContentFromForm(form).steps).toEqual(steps);
    expect(validateProcedure(form, zhT).ok).toBe(true);
  });

  it('GO19b: refuses params that are no JSON object and a gate that was not picked, each at its own field', () => {
    const errorsOf = (step: Partial<ProcedureStepForm>) => {
      const result = validateProcedure(
        { name: 'p', description: 'd', steps: [{ ...EMPTY_STEP, ...step }] },
        zhT,
      );
      return result.ok ? [] : Object.keys(result.errors);
    };
    const action = { kind: 'operation', gatekeeperId: 'gk-1', operationName: 'restart' } as const;
    expect(errorsOf({ ...action, paramsText: '{"site": "east"}' })).toEqual([]);
    expect(errorsOf({ ...action, paramsText: '{"site": ' })).toEqual(['steps.0.params']);
    expect(errorsOf({ ...action, paramsText: '["east"]' })).toEqual(['steps.0.params']);
    const ask = { kind: 'approval', description: 'Go on?' } as const;
    expect(
      errorsOf({ ...ask, decider: { ...EMPTY_STEP.decider, approver: 'gate', gatekeeperId: '' } }),
    ).toEqual(['steps.0.approver']);
    // What the form had for another kind is not sent, nor does it stand in the way.
    expect(errorsOf({ ...ask, paramsText: '{"site": ' })).toEqual([]);
  });

  it('GO19b: an approver it cannot read is a gate still to pick, never the requester', () => {
    const step = procedureStepFromWire({
      kind: 'approval',
      description: 'Go on?',
      approver: { kind: 'somebody_new' },
    });
    expect(step.decider).toMatchObject({ approver: 'gate', gatekeeperId: '' });
  });

  it('GO19b: every kind but a verify step has a key in the plan, and keeps it when it is named', () => {
    const steps = [
      { ...EMPTY_STEP, key: 'a', kind: 'verify' as const },
      { ...EMPTY_STEP, key: 'b', kind: 'approval' as const },
      { ...EMPTY_STEP, key: 'c', kind: 'operation' as const, stepKey: 'act' },
      { ...EMPTY_STEP, key: 'd', kind: 'worker' as const, dependsOn: ['step-2'] },
    ];
    expect(procedurePlanKeys(steps)).toEqual([
      { index: 1, key: 'step-2', kind: 'approval' },
      { index: 2, key: 'act', kind: 'operation' },
      { index: 3, key: 'step-4', kind: 'worker' },
    ]);
    // The checkpoint the last one waits for stays it when the step before it is removed.
    expect(withPlanKeysKept(steps, steps.slice(1)).map((step) => step.stepKey)).toEqual([
      'step-2',
      'act',
      '',
    ]);
  });

  it('GO19b: a step that names nothing to wait for waits for the one before it, of any kind in the plan, and for those it takes from', () => {
    const steps = [
      { ...EMPTY_STEP, key: 'a', kind: 'worker' as const, stepKey: 'scan' },
      { ...EMPTY_STEP, key: 'b', kind: 'approval' as const, stepKey: 'ask' },
      {
        ...EMPTY_STEP,
        key: 'c',
        kind: 'operation' as const,
        stepKey: 'act',
        bindings: [{ uid: 'u', to: 'host', from: 'scan', path: 'host' }],
      },
      // Not a step of the plan: nothing waits for it.
      { ...EMPTY_STEP, key: 'd', kind: 'verify' as const },
      { ...EMPTY_STEP, key: 'e', kind: 'worker' as const },
    ];
    expect(steps.map((_, index) => procedureDefaultWaits(steps, index))).toEqual([
      [],
      ['scan'],
      ['ask', 'scan'],
      ['act'],
      ['act'],
    ]);
  });

  it('a move or a removal keeps the default key of a step something names (legacy 453)', () => {
    const worker = (key: string, patch: Partial<ProcedureStepForm> = {}): ProcedureStepForm => ({
      ...EMPTY_STEP,
      key,
      kind: 'worker',
      definitionId: 'wd',
      ...patch,
    });
    const a = worker('a');
    const b = worker('b');
    const c = worker('c', { dependsOn: ['step-2'] });
    // Removing the first: b (named as step-2) keeps that key, and c — which would now be step-2,
    // the key c's own dependency means b by — keeps step-3.
    const removed = withPlanKeysKept([a, b, c], [b, c]);
    expect(removed.map((step) => step.stepKey)).toEqual(['step-2', 'step-3']);
    // A Procedure whose steps simply follow one another gets no keys written into it.
    const plain = withPlanKeysKept(
      [a, worker('b2'), worker('c2')],
      [worker('c2'), a, worker('b2')],
    );
    expect(plain.map((step) => step.stepKey)).toEqual(['', '', '']);
    // A step that would take a key something names (meaning another step) keeps its own.
    const x = worker('x', { bindings: [{ uid: 'u', to: 'h', from: 'step-1', path: 'p' }] });
    const taken = withPlanKeysKept([a, b, x], [b, x]);
    expect(taken.map((step) => step.stepKey)).toEqual(['step-2', '']);
  });

  it('renaming a step’s key renames what named it (legacy 453)', () => {
    const named = {
      ...EMPTY_STEP,
      key: 'n',
      kind: 'worker' as const,
      dependsOn: ['step-1', 'other'],
      bindings: [{ uid: 'u', to: 'h', from: 'step-1', path: 'p' }],
    };
    const [renamed] = withPlanKeyRenamed([named], 'step-1', 'fetch');
    expect(renamed?.dependsOn).toEqual(['fetch', 'other']);
    expect(renamed?.bindings[0]?.from).toBe('fetch');
  });
});

describe('worker definition form → propose_worker_definition{definition}', () => {
  it('always sends `capabilities` for entry, and only non-empty lists for worker', () => {
    expect(
      workerDefinitionContentFromForm({
        kind: 'entry',
        name: '',
        description: '',
        systemPrompt: 'You are the entry agent.',
        model: '',
        capabilities: '',
        gates: 'gk-1',
        skills: 's',
        egressDeny: '',
        tokenBudget: '600000',
        inputSchema: null,
        outputSchema: null,
      }),
    ).toEqual({ systemPrompt: 'You are the entry agent.', capabilities: [] });
    expect(
      workerDefinitionContentFromForm({
        kind: 'worker',
        name: 'Restarter',
        description: '',
        systemPrompt: 'p',
        model: 'provider/model',
        capabilities: 'search\ntraverse',
        gates: 'gk-1',
        skills: '',
        egressDeny: '.internal',
        tokenBudget: '',
        inputSchema: null,
        outputSchema: null,
      }),
    ).toEqual({
      systemPrompt: 'p',
      model: 'provider/model',
      name: 'Restarter',
      capabilities: ['search', 'traverse'],
      gates: ['gk-1'],
      egressDeny: ['.internal'],
    });
  });

  it('validates with the kind-specific schema and round-trips a wire definition into the form', () => {
    const form = workerDefinitionFormFromWire('worker', {
      systemPrompt: 'p',
      name: 'n',
      skills: ['a', 'b'],
      capabilities: ['search'],
      bogus: 1,
    });
    expect(form).toMatchObject({ kind: 'worker', systemPrompt: 'p', name: 'n', skills: 'a\nb' });
    expect(validateWorkerDefinition(form, zhT).ok).toBe(true);
    const invalid = validateWorkerDefinition({ ...form, systemPrompt: '' }, zhT);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(Object.keys(invalid.errors)).toEqual(['systemPrompt']);
  });

  it('S11 GO13: a worker’s contracts round-trip wire → form → wire; an entry form carries none', () => {
    const inputSchema = {
      type: 'object',
      properties: { host: { type: 'string', description: 'Which host' } },
      required: ['host'],
    };
    // A shape the field list cannot say stays JSON, and comes back as it came.
    const outputSchema = {
      type: 'object',
      properties: { items: { type: 'array', items: { type: 'string' } } },
    };
    const form = workerDefinitionFormFromWire('worker', {
      systemPrompt: 'p',
      inputSchema,
      outputSchema,
    });
    expect(form.inputSchema?.mode).toBe('fields');
    expect(form.outputSchema?.mode).toBe('json');
    expect(workerDefinitionContentFromForm(form)).toEqual({
      systemPrompt: 'p',
      inputSchema,
      outputSchema,
    });
    expect(validateWorkerDefinition(form, zhT).ok).toBe(true);
    const entry = workerDefinitionFormFromWire('entry', { systemPrompt: 'p', inputSchema });
    expect(entry.inputSchema).toBeNull();
    expect(
      workerDefinitionContentFromForm({ ...entry, capabilities: 'search' }),
    ).not.toHaveProperty('inputSchema');
  });

  it('S11 GO13: a contract the form cannot send is marked where it is — JSON that does not parse, a field without a name, a schema the platform refuses', () => {
    const base = workerDefinitionFormFromWire('worker', { systemPrompt: 'p' });
    const broken = validateWorkerDefinition(
      {
        ...base,
        inputSchema: { mode: 'json', text: '{"type": ' },
        outputSchema: {
          mode: 'fields',
          rows: [{ uid: 'r1', name: '', kind: 'string', required: false, description: '' }],
          hadProperties: false,
          hadRequired: false,
        },
      },
      zhT,
    );
    expect(broken.ok).toBe(false);
    if (!broken.ok) {
      expect(broken.errors.inputSchema).toMatch(/^不是合法的 JSON$/);
      expect(Object.keys(broken.errors)).toContain('outputSchema.fields.0');
    }
    // `pattern` is not a keyword a contract may use (the step output schema rules).
    const refused = validateWorkerDefinition(
      {
        ...base,
        inputSchema: {
          mode: 'json',
          text: JSON.stringify({
            type: 'object',
            properties: { h: { type: 'string', pattern: 'x' } },
          }),
        },
      },
      zhT,
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(Object.keys(refused.errors).some((key) => key.startsWith('inputSchema'))).toBe(true);
    }
  });

  it('legacy 1123: a declared budget above the workspace’s cap is held to it, from a definition or a form’s text', () => {
    expect(cappedTokenBudget(5_000_000, 2_000_000)).toBe(2_000_000);
    expect(cappedTokenBudget('5,000,000', 2_000_000)).toBe(2_000_000);
    // At or under the cap, it is what a Task gets.
    expect(cappedTokenBudget(2_000_000, 2_000_000)).toBeNull();
    expect(cappedTokenBudget('600000', 2_000_000)).toBeNull();
    // No cap set, or the cap not known: nothing to say.
    expect(cappedTokenBudget(5_000_000, null)).toBeNull();
    expect(cappedTokenBudget(5_000_000, undefined)).toBeNull();
    // Not a declaration: nothing declared, or text the form marks.
    expect(cappedTokenBudget(undefined, 2_000_000)).toBeNull();
    expect(cappedTokenBudget('', 2_000_000)).toBeNull();
    expect(cappedTokenBudget('600k', 2_000_000)).toBeNull();
    expect(cappedTokenBudget(0, 2_000_000)).toBeNull();
  });

  it('legacy 967 stage 4: a worker’s declared token budget round-trips wire → form → wire; blank declares none', () => {
    expect(WORKER_TOKEN_BUDGET_PRESETS).toEqual([200_000, 600_000, 2_000_000]);
    const form = workerDefinitionFormFromWire('worker', { systemPrompt: 'p', tokenBudget: 600000 });
    expect(form.tokenBudget).toBe('600000');
    expect(workerDefinitionContentFromForm(form)).toEqual({
      systemPrompt: 'p',
      tokenBudget: 600000,
    });
    expect(validateWorkerDefinition(form, zhT)).toEqual({
      ok: true,
      value: { systemPrompt: 'p', tokenBudget: 600000 },
    });
    // Grouping a person types is read past; a blank declares none.
    expect(
      workerDefinitionContentFromForm({ ...form, tokenBudget: ' 1,500_000 ' }).tokenBudget,
    ).toBe(1_500_000);
    expect(workerDefinitionContentFromForm({ ...form, tokenBudget: '  ' })).not.toHaveProperty(
      'tokenBudget',
    );
    // What is not a whole number on the wire is left out of the form, never shown as one.
    expect(
      workerDefinitionFormFromWire('worker', { systemPrompt: 'p', tokenBudget: '600000' })
        .tokenBudget,
    ).toBe('');
    expect(
      workerDefinitionFormFromWire('worker', { systemPrompt: 'p', tokenBudget: 1.5 }).tokenBudget,
    ).toBe('');
    // An entry definition declares no budget: the form neither reads nor sends one.
    const entry = workerDefinitionFormFromWire('entry', { systemPrompt: 'p', tokenBudget: 600000 });
    expect(entry.tokenBudget).toBe('');
    expect(workerDefinitionContentFromForm({ ...entry, tokenBudget: '600000' })).not.toHaveProperty(
      'tokenBudget',
    );
  });

  it('legacy 967 stage 4: a budget the platform would refuse is marked on the field', () => {
    const base = workerDefinitionFormFromWire('worker', { systemPrompt: 'p' });
    for (const text of ['abc', '0', '1.5', '-5', '600k']) {
      const result = validateWorkerDefinition({ ...base, tokenBudget: text }, zhT);
      expect(result.ok, text).toBe(false);
      if (!result.ok) {
        expect(result.errors).toEqual({ tokenBudget: '填一个大于 0 的整数，或者选「不声明」' });
      }
    }
    const tooMuch = validateWorkerDefinition(
      { ...base, tokenBudget: String(MAX_DECLARED_TOKEN_BUDGET + 1) },
      zhT,
    );
    expect(tooMuch.ok).toBe(false);
    if (!tooMuch.ok) expect(tooMuch.errors).toEqual({ tokenBudget: '最多 10,000,000' });
    expect(
      validateWorkerDefinition({ ...base, tokenBudget: String(MAX_DECLARED_TOKEN_BUDGET) }, zhT).ok,
    ).toBe(true);
  });

  it('S11 GO13: workerContractOf reads only a contract that parses as one', () => {
    const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    expect(workerContractOf({ systemPrompt: 'p', outputSchema })).toEqual({ outputSchema });
    expect(workerContractOf({ inputSchema: { type: 'string' }, outputSchema: 'nope' })).toEqual({});
    expect(workerContractOf({})).toEqual({});
  });
});

describe('helpers', () => {
  it('splitList / parseJsonObject', () => {
    expect(splitList(' a, b \n\nc ')).toEqual(['a', 'b', 'c']);
    expect(parseJsonObject('{"a":1}', zhT)).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonObject('[1]', zhT).ok).toBe(false);
    expect(parseJsonObject('{', zhT).ok).toBe(false);
  });

  it('parseMarkdownBlocks: headings, fenced code, lists, paragraphs', () => {
    const blocks = parseMarkdownBlocks(
      '# Title\n\nFirst line\nsecond line\n\n- a\n- b\n\n1. one\n2) two\n\n```sh\nls -la\n```\n',
    );
    expect(blocks).toEqual([
      { kind: 'heading', level: 1, text: 'Title' },
      { kind: 'paragraph', text: 'First line second line' },
      { kind: 'list', ordered: false, items: ['a', 'b'] },
      { kind: 'list', ordered: true, items: ['one', 'two'] },
      { kind: 'code', lang: 'sh', text: 'ls -la' },
    ]);
    expect(parseMarkdownBlocks('```\nunclosed')).toEqual([
      { kind: 'code', lang: '', text: 'unclosed' },
    ]);
  });

  it('parseMarkdownBlocks: a line wrapped under a list item joins that item, indented or not', () => {
    // The shape of packs/ops-base/1/skills/docker-triage.md: long items wrapped onto the next line.
    const blocks = parseMarkdownBlocks(
      [
        '- `search` for the container; `get_object` and `traverse` show',
        '  the host, image and volumes around it.',
        '- `list_facts` gives its recorded state, and',
        '  `graph_freshness` how old that record is. The collector writes these;',
        '  a stale record is a reason to observe.',
        '- `state_at` answers',
        'what changed, and when.',
        '',
        '1. First step',
        '   wrapped.',
        '',
        'A paragraph',
        '  wrapped too.',
      ].join('\n'),
    );
    expect(blocks).toEqual([
      {
        kind: 'list',
        ordered: false,
        items: [
          '`search` for the container; `get_object` and `traverse` show the host, image and volumes around it.',
          '`list_facts` gives its recorded state, and `graph_freshness` how old that record is. The collector writes these; a stale record is a reason to observe.',
          '`state_at` answers what changed, and when.',
        ],
      },
      { kind: 'list', ordered: true, items: ['First step wrapped.'] },
      { kind: 'paragraph', text: 'A paragraph wrapped too.' },
    ]);
  });
});

// S8 W3 K2 (leftover 84): opsRunnerTemplateForm's own capabilities-prefill rule — no hardcoded
// capability list, driven purely by `list_capability_names`' own `mode` field.
describe('opsRunnerTemplateForm (leftover 84 — capabilities prefill)', () => {
  it('preselects every non-execute-mode name plus request_action, in that order', () => {
    const form = opsRunnerTemplateForm([
      { name: 'assert_fact', mode: 'write' },
      { name: 'get_object', mode: 'observe' },
      { name: 'propose_skill', mode: 'propose' },
      { name: 'request_action', mode: 'execute' },
    ]);
    expect(form.name).toBe('ops-runner');
    expect(form.kind).toBe('worker');
    expect(splitList(form.capabilities)).toEqual([
      'assert_fact',
      'get_object',
      'propose_skill',
      'request_action',
    ]);
  });

  // Legacy 642: an ops-runner starts no Worker of its own — the kernel's default for a definition
  // without `capabilities` leaves the two out, and so does the template.
  it('leaves out the two that start Workers — finding one (observe) and invoking it (write)', () => {
    const form = opsRunnerTemplateForm([
      { name: 'find_workers', mode: 'observe' },
      { name: 'get_object', mode: 'observe' },
      { name: 'invoke_worker', mode: 'write' },
      { name: 'request_action', mode: 'execute' },
    ]);
    expect(splitList(form.capabilities)).toEqual(['get_object', 'request_action']);
  });

  it('never submits only request_action — an empty directory still yields request_action alone, not an empty list', () => {
    const form = opsRunnerTemplateForm([]);
    expect(splitList(form.capabilities)).toEqual(['request_action']);
  });

  it('does not double-list request_action when the directory already reports it', () => {
    const form = opsRunnerTemplateForm([
      { name: 'get_object', mode: 'observe' },
      { name: 'request_action', mode: 'execute' },
    ]);
    expect(splitList(form.capabilities)).toEqual(['get_object', 'request_action']);
  });

  it('excludes every execute-mode name except request_action', () => {
    const form = opsRunnerTemplateForm([
      { name: 'get_object', mode: 'observe' },
      { name: 'publish_skill', mode: 'execute' },
      { name: 'request_action', mode: 'execute' },
    ]);
    const capabilities = splitList(form.capabilities);
    expect(capabilities).not.toContain('publish_skill');
    expect(capabilities.filter((name) => name === 'request_action')).toHaveLength(1);
  });

  it('audit P1-7: the gates granted to the reader start ticked; none granted leaves none', () => {
    expect(splitList(opsRunnerTemplateForm([], ['g-1', 'g-2']).gates)).toEqual(['g-1', 'g-2']);
    expect(splitList(opsRunnerTemplateForm([]).gates)).toEqual([]);
  });
});

describe('issueMessage', () => {
  it('turns zod default issues into the viewer’s language', () => {
    expect(
      issueMessage(
        {
          path: ['x'],
          message: 'Too big: expected string to have <=64 characters',
          code: 'too_big',
          origin: 'string',
          maximum: 64,
        },
        zhT,
      ),
    ).toBe('最多 64 个字符');
    expect(
      issueMessage(
        {
          path: ['x'],
          message: 'Invalid input: expected string, received undefined',
          code: 'invalid_type',
        },
        zhT,
      ),
    ).toBe('必填');
    expect(
      issueMessage(
        {
          path: ['x'],
          message: 'Invalid option: expected one of "只读"|"读写"',
          code: 'invalid_value',
          values: ['只读', '读写'],
        },
        zhT,
      ),
    ).toBe('只能是：只读、读写');
    expect(
      issueMessage(
        { path: ['x'], message: 'egressDeny entry "1.2.3.4" is an IP address', code: 'custom' },
        zhT,
      ),
    ).toBe('「1.2.3.4」是 IP 地址：这里只填主机名（私有网段已经按地址拦截）');
    expect(
      issueMessage(
        { path: ['x'], message: 'egressDeny entry "a b" is not a host name (…)', code: 'custom' },
        zhT,
      ),
    ).toContain('不是合法的主机名');
    expect(issueMessage({ path: ['x'], message: 'something else', code: 'custom' }, zhT)).toBe(
      '这一项的值不被接受',
    );
  });
});

describe('legacy 528: validation messages say what is wrong, in the viewer’s words, where it is', () => {
  const enT: Translate = (_zh, en) => en;

  it('a Worker step’s version 0 is refused as not greater than 0, not as less than 0', () => {
    const result = validateProcedure(
      {
        name: 'Deploy',
        description: 'Deploy web',
        steps: [{ ...EMPTY_STEP, kind: 'worker', definitionId: 'wd-1', version: '0' }],
      },
      zhT,
    );
    expect(result.ok ? null : result.errors['steps.0.version']).toBe('必须大于 0');
  });

  it('every egressDeny refusal is one sentence with no English left in it', () => {
    const refused = (entry: string) => {
      const result = validateWorkerDefinition(
        { ...EMPTY_WORKER_DEFINITION_FORM, systemPrompt: 'Fix.', egressDeny: entry },
        zhT,
      );
      return result.ok ? null : (result.errors.egressDeny ?? null);
    };
    expect(refused('http://x y')).toBe(
      '「http://x y」不是合法的主机名：不要带协议、端口、路径、网段或空格',
    );
    expect(refused('a*b.example')).toBe('「a*b.example」里不支持通配符 *');
    expect(refused('foo.123')).toBe('「foo.123」以数字结尾，会被当成 IPv4 地址：这里只填主机名');
    expect(refused('1.2.3.4')).toBe(
      '「1.2.3.4」是 IP 地址：这里只填主机名（私有网段已经按地址拦截）',
    );
  });

  it('a condition no branch takes names the field the closest branch refuses', () => {
    const said = (value: unknown, t: Translate = zhT) => {
      const parsed = PredicateSchema.safeParse(value);
      return parsed.success ? null : fieldErrorsFromIssues(parsed.error.issues, t)._;
    };
    const comparisons = 'eq、ne、gt、gte、lt、lte、contains';
    expect(said({ path: 'a', op: 'eqq', value: 1 })).toBe(`「op」只能是：${comparisons}`);
    expect(said({ path: 'a', op: 'eqq', value: 1 }, enT)).toBe(
      'op: Must be one of: eq, ne, gt, gte, lt, lte, contains',
    );
    expect(said({ all: [{ path: 'a', op: 'eqq', value: 1 }] })).toBe(
      `all 第 1 项的「op」只能是：${comparisons}`,
    );
    expect(said({ all: [{ path: 'a', op: 'eqq', value: 1 }] }, enT)).toBe(
      'op in all item 1: Must be one of: eq, ne, gt, gte, lt, lte, contains',
    );
    // Only `value` missing: the comparison is the shape meant, not `exists`.
    expect(said({ not: { path: 'a', op: 'gt' } })).toBe('not 的「value」要填一个值');
    expect(said({ path: 'a', op: 'exists', value: 1 })).toMatch(/^不能有这些字段：value$/);
    // Nothing to go by: still the plain sentence.
    expect(said({})).toBe('这一项的值不被接受');
  });
});
