import type { OutputSchema, ProcedureBinding } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import {
  parsedProcedureSteps,
  procedureBindingIssue,
  procedureDependencySentence,
  procedurePlanPlaces,
  procedureTemplateProblemText,
  procedureWorkersByKey,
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
      "the Procedure has no worker step — a goal's plan runs at least one Worker",
      /^这个流程没有 Worker 步骤：目标的计划至少要运行一个 Worker$/,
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
