import type { OutputSchema, ProcedureBinding } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import {
  type ProcedureOperations,
  noPlanProblem,
  parsedProcedureSteps,
  procedureActionSentence,
  procedureActions,
  procedureBindingIssue,
  procedureCheckpointWait,
  procedureDependencySentence,
  procedureNoPlanReason,
  procedureNoPlanText,
  procedurePlanPlaces,
  procedureTemplateProblemText,
  procedureUnheldSteps,
  procedureWorkersByKey,
  unheldStepsText,
} from './procedure-template.js';

const zh: Translate = (z) => z;
const en: Translate = (_z, e) => e;

describe('procedureTemplateProblemText (UX acceptance of #722, P2-1)', () => {
  // Each as the kernel words it (application/goal/from-procedure.ts, plan.ts, the binding path
  // checks in substrate/epistemic/predicate.ts).
  const cases: readonly (readonly [string, RegExp])[] = [
    [
      'step "scan": bindings[2]: path "zone": the parameters schema does not declare "zone" in the parameters',
      /^步骤 scan 的第 3 个绑定：路径 zone 取不到值：启动参数里没有声明 zone$/,
    ],
    [
      'step "scan": bindings[0]: path "cfg.zone": the parameters schema does not declare "zone" in cfg',
      /^步骤 scan 的第 1 个绑定：路径 cfg\.zone 取不到值：启动参数的 cfg 里没有声明 zone$/,
    ],
    [
      'step "scan": bindings[0]: takes from $params, but the Procedure declares no parameters',
      /^步骤 scan 的第 1 个绑定：取自启动参数，但这个流程没有声明启动参数$/,
    ],
    [
      'the plan it makes: step "apply": bindings[1]: takes from step "scan", which this step does not depend on — add it to dependsOn, beside every other step this one has to wait for: a step that says dependsOn waits for those alone',
      /^步骤 apply 的第 2 个绑定：取自步骤 scan，但这一步不等它完成：要把它加进「要等的步骤」（JSON 里的 dependsOn），连同这一步还要等的其他步骤；写了就只等写上的，不再自动等上一步$/,
    ],
    // Legacy 455: a step the plan does not have, or the step itself, is said first.
    [
      'the plan it makes: step "apply": bindings[1]: takes from step "missing", which is not in the plan',
      /^步骤 apply 的第 2 个绑定：取自步骤 missing，但计划里没有这个步骤$/,
    ],
    [
      'the plan it makes: step "apply": bindings[0]: takes from this step itself — a binding takes from a step this one depends on',
      /^步骤 apply 的第 1 个绑定：取自这一步自己，绑定只能取自它要等的步骤$/,
    ],
    [
      'the plan it makes: step "apply": bindings[0]: step "scan" declares no outputSchema — a binding takes only from a declared output',
      /^步骤 apply 的第 1 个绑定：步骤 scan 没有声明输出约定，绑定只能取自声明过的输出$/,
    ],
    [
      'the plan it makes: step "apply": bindings[0]: path "nope": the output schema does not declare "nope" in the output of step "scan"',
      /^步骤 apply 的第 1 个绑定：路径 nope 取不到值：步骤 scan 的输出约定里没有声明 nope$/,
    ],
    [
      'the plan it makes: step "apply": bindings[0]: path "hosts.x": hosts is not an object in the output schema of step "scan"',
      /^步骤 apply 的第 1 个绑定：路径 hosts\.x 取不到值：步骤 scan 的输出的 hosts 不是对象$/,
    ],
    [
      'step "scan": bindings[0]: path "site.x": the parameters is not an object in the parameters schema',
      /^步骤 scan 的第 1 个绑定：路径 site\.x 取不到值：启动参数不是对象$/,
    ],
    [
      'step "scan": bindings[1]: puts its value at "site", where bindings[0] puts its own at "site"',
      /^步骤 scan 的第 2 个绑定：放到 site，和第 1 个绑定放的 site 重叠$/,
    ],
    [
      'step "scan": bindings[0]: puts its value at "hosts", where the binding from step "fetch" puts its own at "hosts"',
      /^步骤 scan 的第 1 个绑定：放到 hosts，和取自步骤 fetch 的绑定放的 hosts 重叠$/,
    ],
    [
      'step "scan": bindings[0]: the input already has a value at "site" — take it out of the input, or bind another field',
      /^步骤 scan 的第 1 个绑定：写定的输入在 site 已经有值：把它从输入里去掉，或者绑到别的字段$/,
    ],
    [
      'step "scan": the input must be an object when the step has bindings — a binding fills a field of it',
      /^步骤 scan：有绑定时，写定的输入必须是对象，绑定是往它的字段里填值$/,
    ],
    [
      'the plan it makes: step "step-2": depends on "missing", which is not in the plan',
      /^步骤 step-2：要等的步骤 missing 不在计划里$/,
    ],
    [
      "the Procedure has no step that runs a Worker or takes an action — a goal's plan has at least one",
      /^不能用这个流程生成目标：它没有运行 Worker 或执行动作的步骤。$/,
    ],
    // GO19b: an action the plan cannot have, and a param that is fixed and bound at once.
    [
      'Procedure step 2 calls "svc.restart", and this version of the Procedure does not record which definition of it — publish a new version of the Procedure',
      /^不能用这个版本生成目标：.*第 2 步（svc\.restart）.*发布一个新版本就会记下来。$/,
    ],
    [
      'Procedure step 2 calls "svc.restart", and this version of the Procedure records no definition of it, since the published one could not be read — publish a corrected definition of the Operation, then a new version of the Procedure',
      /^不能用这个版本生成目标：.*第 2 步（svc\.restart）的动作定义读不出来。/,
    ],
    [
      'Procedure step 1 calls "svc.status", which is observe-class — an operation step acts; what only looks is the check of a verify step, or a worker step\'s',
      /^不能用这个版本生成目标：第 1 步（svc\.status）只查看/,
    ],
    [
      'step "act": bindings[0]: the params already have a value at "site" — take it out of the params, or bind another field',
      /^步骤 act 的第 1 个绑定：写定的参数在 site 已经有值：把它从参数里去掉，或者绑到别的参数$/,
    ],
    // A3: the deliverable (UX acceptance of #1915).
    [
      `Procedure step 3 says the goal's deliverable is its own, and so does step "write" — a goal has one`,
      /^第 3 步和步骤 write 都选了交付物：一个目标只有一个交付物$/,
    ],
    [
      'the plan it makes: deliverable: step "write" declares no outputSchema — the deliverable is a field of a declared output',
      /^交付物：步骤 write 没有声明输出约定，交付物要是它声明过的一个输出字段$/,
    ],
    [
      'the plan it makes: deliverable: the outputSchema of step "write" declares no property "report" at its top level',
      /^交付物：步骤 write 的输出约定最外层没有字段 report$/,
    ],
    [
      'the plan it makes: deliverable: "report" of step "write" is not declared as text — the deliverable is a text a person reads (type string)',
      /^交付物：步骤 write 的字段 report 不是文本，交付物要是给人读的一段文本$/,
    ],
    [
      'the plan it makes: deliverable: the outputSchema of step "write" does not require "report" — list it in required, so that the step cannot end without it',
      /^交付物：步骤 write 的字段 report 不是必填，要设成必填，这一步才不会漏交$/,
    ],
    [
      'the plan it makes: deliverable: every read hides what a field named "token" holds — give the field another name',
      /^交付物：字段名 token 像是密钥，它的内容在哪里读都会被遮住，请换个字段名$/,
    ],
    [
      'the plan it makes: deliverable: the name "re\\u{200D}port" holds a character nobody sees — give the field a name without it',
      /^交付物：字段名 re\\u\{200D\}port 里有看不见的字符，请换个字段名$/,
    ],
  ];

  it.each(cases)('%s', (problem, expected) => {
    expect(procedureTemplateProblemText(problem, zh)).toMatch(expected);
    // The English console shows the kernel's own text.
    expect(procedureTemplateProblemText(problem, en)).toBe(problem);
  });

  it('shows a problem it does not know as the kernel wrote it', () => {
    for (const problem of [
      'the plan it makes: the plan carries 1 suspected credential, at plan.steps.0.input.password',
      'step "scan": bindings[0]: path "a[": does not compile',
      'something new',
    ]) {
      expect(procedureTemplateProblemText(problem, zh)).toBe(problem);
    }
  });
});

describe('procedurePlanPlaces (GO19b-4)', () => {
  const worker = (key: string, fields: Record<string, unknown> = {}) => ({
    kind: 'worker',
    definitionId: 'wd',
    version: 1,
    key,
    ...fields,
  });
  const takes = (...from: string[]) => ({
    bindings: from.map((key, at) => ({ to: `f${at}`, from: key, path: 'x' })),
  });
  const sentences = (...raw: unknown[]) =>
    [...procedurePlanPlaces(parsedProcedureSteps(raw))].map(
      ([index, place]) => `${index} ${procedureDependencySentence(place, zh)}`,
    );

  it('a step waits for the plan step before it, whatever its kind, and the earlier ones it takes from', () => {
    expect(
      sentences(
        worker('scan'),
        { kind: 'verify', description: 'It is up.' },
        { kind: 'approval', description: 'Go on?' },
        { kind: 'operation', gatekeeperId: 'g', operationName: 'cert.replace', ...takes('scan') },
        worker('report', takes('$params', 'step-4', 'scan', 'later', 'report')),
        worker('later', { dependsOn: ['scan'], ...takes('scan') }),
      ),
    ).toEqual([
      '0 最先开始',
      '2 等上一步 scan 完成后开始',
      '3 等上一步 step-3 和它取值的步骤 scan 完成后开始',
      '4 等上一步 step-4 和它取值的步骤 scan 完成后开始',
      '5 等步骤 scan 完成后开始',
    ]);
  });
});

describe('procedureBindingIssue (UX acceptance of #722, P3-1)', () => {
  const PARAMETERS: OutputSchema = {
    type: 'object',
    properties: { site: { type: 'string' } },
    additionalProperties: false,
  };
  const steps = parsedProcedureSteps([
    { kind: 'worker', definitionId: 'wd', version: 1, key: 'scan' },
    {
      kind: 'worker',
      definitionId: 'wd',
      version: 1,
      key: 'fetch',
      outputSchema: { type: 'object' },
      dependsOn: [],
    },
    { kind: 'worker', definitionId: 'wd', version: 1, key: 'apply' },
  ]);
  const places = procedurePlanPlaces(steps);
  const workers = procedureWorkersByKey(steps, places);
  const apply = places.get(2);
  if (!apply) throw new Error('no place for apply');
  const issue = (binding: ProcedureBinding, parameters: OutputSchema | null = PARAMETERS) =>
    procedureBindingIssue(binding, apply, workers, parameters, zh);

  it('marks what publishing would be refused for', () => {
    expect(issue({ to: 'zone', from: '$params', path: 'zone' })).toMatch(/没有声明 zone/);
    expect(issue({ to: 'site', from: '$params', path: 'site' }, null)).toMatch(/没有声明启动参数/);
    expect(issue({ to: 'x', from: 'missing', path: 'x' })).toMatch(/没有叫 missing 的 Worker 步骤/);
    // Legacy 455: from the step itself is said as that, not as "add it to dependsOn".
    const self = issue({ to: 'x', from: 'apply', path: 'x' });
    expect(self).toMatch(/取自它自己/);
    expect(self).not.toMatch(/dependsOn/);
    // apply, which takes from nothing here, waits for the step before it (fetch) by default, not for
    // scan: what it is told says that writing dependsOn ends the default.
    expect(issue({ to: 'x', from: 'scan', path: 'x' })).toMatch(
      /不等步骤 scan 完成.*只等写上的，不再自动等上一步/,
    );
    const scanFirst = procedureBindingIssue(
      { to: 'x', from: 'fetch', path: 'x' },
      { key: 'apply', dependsOn: ['fetch', 'scan'], defaulted: false },
      workers,
      PARAMETERS,
      zh,
    );
    expect(scanFirst).toBeNull();
    expect(
      procedureBindingIssue(
        { to: 'x', from: 'scan', path: 'x' },
        { key: 'apply', dependsOn: ['scan'], defaulted: false },
        workers,
        PARAMETERS,
        zh,
      ),
    ).toMatch(/步骤 scan 没有声明输出约定/);
  });

  it('leaves the rest to the kernel', () => {
    expect(issue({ to: 'site', from: '$params', path: 'site' })).toBeNull();
    expect(issue({ to: 'x', from: 'fetch', path: 'anything.deeper' })).toBeNull();
    expect(
      issue({ to: 'zone', from: '$params', path: 'zone' }, { type: 'object', properties: {} }),
    ).toBeNull();
  });
});

const GATE = '5f0c1a52-8a2e-4f3b-9c61-0d2b7e4a9f10';
const worker = (key: string, rest: Record<string, unknown> = {}) => ({
  kind: 'worker',
  definitionId: 'wd',
  version: 1,
  key,
  ...rest,
});
const action = (key: string, rest: Record<string, unknown> = {}) => ({
  kind: 'operation',
  gatekeeperId: GATE,
  operationName: 'svc.restart',
  key,
  ...rest,
});
const checkpoint = (key: string, rest: Record<string, unknown> = {}) => ({
  kind: 'approval',
  description: 'go on?',
  key,
  ...rest,
});

describe('why a Procedure makes no goal (GO19b, goal/from-procedure.ts)', () => {
  const reason = (raw: readonly unknown[], operations?: ProcedureOperations) =>
    procedureNoPlanReason(parsedProcedureSteps(raw), operations);
  const pin = (stepIndex: number, acts = true) => ({ stepIndex, operationVersion: 3, acts });

  it('by what its actions were published with; a checkpoint alone is no plan', () => {
    const steps = [worker('scan'), action('act'), action('again')];
    expect(reason(steps, [pin(1), pin(2)])).toBeNull();
    expect(reason(steps, null)).toEqual({
      reason: 'not_recorded',
      steps: [
        { n: 2, action: 'svc.restart' },
        { n: 3, action: 'svc.restart' },
      ],
    });
    expect(reason(steps, [pin(2)])).toEqual({
      reason: 'unreadable',
      steps: [{ n: 2, action: 'svc.restart' }],
    });
    expect(reason(steps, [pin(1, false), pin(2)])).toEqual({
      reason: 'only_looks',
      steps: [{ n: 2, action: 'svc.restart' }],
    });
    expect(reason([checkpoint('ask'), { kind: 'verify', description: 'looks fine' }])).toEqual({
      reason: 'no_step',
      steps: [],
    });
    // A draft has nothing recorded yet, and a version without actions never has.
    expect(reason(steps)).toBeNull();
    expect(reason([worker('scan'), checkpoint('ask')], null)).toBeNull();
  });

  it('says it for one step and for several', () => {
    const two = reason([action('act'), worker('scan'), action('again')], null);
    if (two === null) throw new Error('it makes a plan');
    expect(procedureNoPlanText(two, zh)).toContain(
      '第 1 步（svc.restart）、第 3 步（svc.restart）',
    );
    expect(procedureNoPlanText(two, en)).toContain(
      'which definition of the action steps 1 (svc.restart), 3 (svc.restart) use was not recorded yet',
    );
    expect(
      procedureNoPlanText({ reason: 'only_looks', steps: [{ n: 2, action: 'svc.status' }] }, en),
    ).toContain('step 2 (svc.status) only looks and changes nothing');
  });

  it('reads the kernel’s refusals back, and leaves other problems alone', () => {
    expect(
      noPlanProblem(
        'Procedure step 2 calls "svc.restart", and this version of the Procedure does not record which definition of it — publish a new version of the Procedure',
      ),
    ).toEqual({ reason: 'not_recorded', steps: [{ n: 2, action: 'svc.restart' }] });
    expect(noPlanProblem('Procedure step 2 calls "svc.restart", and something new')).toBeNull();
    expect(noPlanProblem('step "act": kind: unknown')).toBeNull();
  });
});

describe('what a Procedure does by itself (GO19b)', () => {
  it('names each action by its place, its gate and what it is called with', () => {
    const steps = parsedProcedureSteps([
      worker('scan'),
      action('act', {
        params: { site: 'east' },
        bindings: [
          { to: 'host', from: 'scan', path: 'host' },
          { to: 'count', from: '$params', path: 'n' },
        ],
      }),
      action('bare'),
      action('bound', { bindings: [{ to: 'count', from: '$params', path: 'n' }] }),
    ]);
    const names = new Map([[GATE, 'web-gate']]);
    const places = procedurePlanPlaces(steps);
    const lines = procedureActions(steps).map(({ index, step }) =>
      procedureActionSentence(places.get(index)?.key ?? '', step, names, zh),
    );
    expect(lines[0]).toMatch(
      /^步骤 act：在门「web-gate」上执行 svc\.restart，参数 .*east.*；参数 host .*scan.*；参数 count 来自启动参数的 n$/,
    );
    expect(lines[1]).toBe('步骤 bare：在门「web-gate」上执行 svc.restart，不带参数');
    // All of them bound: it is not called "without params".
    expect(lines[2]).toMatch(
      /^步骤 bound：在门「web-gate」上执行 svc\.restart，参数 count 来自启动参数的 n$/,
    );
  });

  it('adds up what its checkpoints may wait, one after the other, and not its actions’ approvals', () => {
    const wait = (raw: readonly unknown[]) => {
      const steps = parsedProcedureSteps(raw);
      return procedureCheckpointWait(steps, procedurePlanPlaces(steps));
    };
    expect(wait([worker('scan'), action('act')])).toBe(0);
    expect(
      wait([
        checkpoint('a', { timeoutSeconds: 600 }),
        action('act'),
        checkpoint('b', { timeoutSeconds: 1200 }),
      ]),
    ).toBe(1800);
    // Side by side, the longer one counts.
    expect(
      wait([
        checkpoint('a', { timeoutSeconds: 600 }),
        checkpoint('b', { timeoutSeconds: 1200, dependsOn: [] }),
      ]),
    ).toBe(1200);
  });
});

describe('steps a checkpoint does not hold back (GO19b, the kernel’s approval_not_waited_for)', () => {
  const unheld = (raw: readonly unknown[]) => {
    const steps = parsedProcedureSteps(raw);
    return procedureUnheldSteps(steps, procedurePlanPlaces(steps));
  };

  it('a step after it that waits for something else, though another step does wait', () => {
    expect(unheld([worker('scan'), checkpoint('ask'), action('act')])).toEqual([]);
    // Written while a step could not name the checkpoint: `apply` names only what it takes from.
    expect(
      unheld([
        worker('scan'),
        checkpoint('ask'),
        worker('tell'),
        worker('apply', { dependsOn: ['scan'] }),
      ]),
    ).toEqual([{ checkpoint: 'ask', steps: ['apply'] }]);
    // Through another step it does wait.
    expect(
      unheld([checkpoint('ask'), worker('tell'), worker('apply', { dependsOn: ['tell'] })]),
    ).toEqual([]);
  });

  it('when nothing waits for it, also a step before it that it does not wait for itself', () => {
    expect(
      unheld([
        worker('scan'),
        action('act', { dependsOn: [] }),
        checkpoint('ask', { dependsOn: ['scan'] }),
      ]),
    ).toEqual([{ checkpoint: 'ask', steps: ['act'] }]);
    // Something does wait for it: then one written before it was never meant to.
    expect(
      unheld([
        worker('scan'),
        action('act', { dependsOn: [] }),
        checkpoint('ask', { dependsOn: ['scan'] }),
        worker('tell'),
      ]),
    ).toEqual([]);
    // Last, and waiting for everything before it: it is there to be read at the end.
    expect(unheld([worker('scan'), action('act'), checkpoint('ask')])).toEqual([]);
  });

  it('says so for one and for several', () => {
    expect(unheldStepsText({ checkpoint: 'ask', steps: ['apply'] }, zh)).toBe(
      '步骤 apply 不等检查点 ask：不管它怎么回答，这一步都会照常开始。',
    );
    expect(unheldStepsText({ checkpoint: 'ask', steps: ['a', 'b'] }, en)).toBe(
      'Steps a, b do not wait for checkpoint ask and start whatever it is answered.',
    );
  });
});
