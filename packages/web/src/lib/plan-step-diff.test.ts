import type {
  ApprovalPlanStep,
  GoalPlan,
  OperationPlanStep,
  PlanStep,
  WorkerPlanStep,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import {
  MAX_INPUT_PATHS,
  type StepFieldChange,
  planStepDiff,
  stepChangeLine,
  stepFieldChangeText,
  stepFieldChanges,
} from './plan-step-diff.js';

const zh: Translate = (text) => text;
const en: Translate = (_zh, text) => text;

const WORKER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const GATE = '11111111-1111-4111-8111-111111111111';
const names = {
  gateNames: new Map([[GATE, 'cert-gate']]),
  workerNames: new Map([[OTHER, 'renewer']]),
};

const step = (overrides: Partial<WorkerPlanStep> = {}): WorkerPlanStep => ({
  key: 'apply',
  worker: { definitionId: WORKER, version: 2 },
  ...overrides,
});
const plan = (...steps: PlanStep[]): GoalPlan => ({ steps });
const texts = (changes: readonly StepFieldChange[], t: Translate = zh) =>
  changes.map((change) => stepFieldChangeText(change, names, t));

describe('planStepDiff (S11 GO15a)', () => {
  it('lists only the steps kept under their key and redefined, in the new plan’s order', () => {
    const before = plan(step({ key: 'fetch' }), step({ key: 'apply' }), step({ key: 'gone' }));
    const after = plan(
      step({ key: 'apply', maxAttempts: 5 }),
      step({ key: 'new' }),
      step({ key: 'fetch', input: { hosts: 3 } }),
    );
    expect(planStepDiff(before, after).map((change) => change.key)).toEqual(['apply', 'fetch']);
    expect(planStepDiff(before, before)).toEqual([]);
  });

  it('says a step that differs only in how it is written still changed, since it starts over', () => {
    const before = plan(step({ dependsOn: ['a', 'b'] }));
    const after = plan(step({ dependsOn: ['b', 'a'], maxAttempts: 3 }));
    const [change] = planStepDiff(before, after);
    expect(change?.changes).toEqual([{ kind: 'notation' }]);
    expect(texts(change?.changes ?? [])).toEqual([
      '只改了写法（比如顺序，或写明了默认值），内容没变',
    ]);
  });
});

describe('stepFieldChanges as sentences (S11 GO15a)', () => {
  it('names the files a step reads instead, from what', () => {
    const changes = stepFieldChanges(
      step({ filesFrom: ['fetch'] }),
      step({ filesFrom: ['side', 'fetch-2'] }),
    );
    expect(texts(changes)).toEqual(['改读 side、fetch-2 留下的文件（原来读 fetch）']);
    expect(texts(changes, en)).toEqual([
      'Reads the files left by side, fetch-2 instead (was fetch)',
    ]);
    expect(texts(stepFieldChanges(step(), step({ filesFrom: ['fetch'] })))).toEqual([
      '读取步骤 fetch 留下的文件',
    ]);
    expect(texts(stepFieldChanges(step({ filesFrom: ['fetch'] }), step()))).toEqual([
      '不再读取步骤 fetch 留下的文件',
    ]);
  });

  it('says the WorkerSpec model, Skills, gates and scope from what to what', () => {
    const before = step({ spec: { model: 'model-a', skills: ['triage', 'audit'] } });
    const after = step({
      spec: { model: 'model-b', skills: ['triage', 'renew'], gates: [GATE], observeScope: [GATE] },
    });
    expect(texts(stepFieldChanges(before, after))).toEqual([
      expect.stringMatching(/^Skill 加上 renew，去掉 audit$/),
      expect.stringMatching(/^门改为 cert-gate（原来沿用 Worker 定义）$/),
      expect.stringMatching(/^模型 model-a → model-b$/),
      '读取范围限定为门 cert-gate（原来不限）',
    ]);
    expect(texts(stepFieldChanges(after, step()))).toEqual([
      'Skill 改回沿用 Worker 定义',
      expect.stringMatching(/^门改回沿用 Worker 定义$/),
      '模型改回沿用 Worker 定义',
      '读取范围改回不限',
    ]);
  });

  it('says what a list set to nothing means for the step (UX P3-2 on #889)', () => {
    const none = step({ spec: { skills: [], gates: [], capabilities: [], observeScope: [] } });
    expect(texts(stepFieldChanges(step(), none))).toEqual([
      expect.stringMatching(/^Skill 改为空：这一步不装载 Skill（原来沿用 Worker 定义）$/),
      expect.stringMatching(/^门改为空：这一步不作用于任何门（原来沿用 Worker 定义）$/),
      expect.stringMatching(/^能力范围改为空：这一步只有每个 Worker 都有的几项基础能力（原来/),
      '读取范围改为空：这一步不能读取任何门（原来不限）',
    ]);
    expect(texts(stepFieldChanges(step(), none), en)).toContain(
      'Capabilities set to none: the step holds only what every Worker has (the Worker’s own before)',
    );
    expect(
      texts(stepFieldChanges(step({ spec: { gates: [GATE] } }), step({ spec: { gates: [] } }))),
    ).toEqual(['门改为空：这一步不作用于任何门']);
  });

  it('says a WorkerSpec’s responsibility and token cap changed without quoting them', () => {
    const changes = stepFieldChanges(
      step({ spec: { instructions: 'Only the hosts.', tokenBudget: 1000 } }),
      step({ spec: { instructions: 'Every host.', tokenBudget: 2000 } }),
    );
    expect(texts(changes)).toEqual([
      '这一步的职责说明改了',
      `每次尝试的 Token 上限 ${(1000).toLocaleString()} → ${(2000).toLocaleString()}`,
    ]);
    expect(texts(changes).join('')).not.toContain('Every host');
  });

  it('names where the input changed, never what it holds', () => {
    const changes = stepFieldChanges(
      step({ input: { hosts: 3, auth: { token: 'old-secret' } } }),
      step({ input: { hosts: 4, auth: { token: 'new-secret' } } }),
    );
    expect(texts(changes)).toEqual([expect.stringMatching(/^输入改了：auth\.token、hosts$/)]);
    expect(texts(changes).join('')).not.toMatch(/secret|3|4/);
    const many = Object.fromEntries(
      Array.from({ length: MAX_INPUT_PATHS + 2 }, (_, index) => [`f${index}`, index]),
    );
    const [wide] = stepFieldChanges(step({ input: {} }), step({ input: many }));
    expect(wide).toMatchObject({ kind: 'input', total: MAX_INPUT_PATHS + 2 });
    expect(texts(wide ? [wide] : [])[0]).toMatch(/等 12 处$/);
    expect(texts(stepFieldChanges(step(), step({ input: [1] })))).toEqual(['输入改了：整个输入']);
  });

  it('says what changed in its order, attempts, Worker, bindings, contract and checks', () => {
    const before = step({
      dependsOn: ['fetch'],
      bindings: [{ to: 'host', from: 'fetch', path: 'host' }],
      acceptance: [
        {
          kind: 'observe_predicate',
          key: 'renewed',
          check: {
            gatekeeperId: GATE,
            operation: 'cert.list',
            expect: { path: 'n', op: 'eq', value: 0 },
          },
        },
      ],
    });
    const after = step({
      worker: { definitionId: OTHER, version: 1 },
      dependsOn: ['side'],
      maxAttempts: 5,
      nested: true,
      bindings: [{ to: 'host', from: 'side', path: 'host' }],
      outputSchema: { type: 'object', properties: {} },
      acceptance: [
        {
          kind: 'observe_predicate',
          key: 'renewed',
          check: {
            gatekeeperId: GATE,
            operation: 'cert.list',
            expect: { path: 'n', op: 'eq', value: 1 },
          },
        },
      ],
    });
    const lines = texts(stepFieldChanges(before, after));
    expect(lines).toEqual([
      // The Worker the page has no name for reads by its short id, never the bare id.
      expect.stringMatching(/^换了 Worker：\S+ v2 → renewer v1$/),
      expect.stringMatching(/^前置步骤加上 side，去掉 fetch$/),
      '最多尝试次数 3 → 5',
      expect.stringMatching(/^改为可以起子 Worker$/),
      '取自前面步骤的输入：加上「输入 host 来自步骤 side 输出的 host」，去掉「输入 host 来自步骤 fetch 输出的 host」',
      '设了输出约定',
      expect.stringMatching(/^这一步的验收：renewed 从「.*0.*」改为「.*1.*」$/),
    ]);
    expect(lines[0]).not.toContain(WORKER);
    expect(
      texts(stepFieldChanges(step(), step({ worker: { definitionId: WORKER, version: 3 } }))),
    ).toEqual(['Worker 改用第 3 版（原来第 2 版）']);
  });

  it('GO19: a step without a Worker reads as what it is, and what it was', () => {
    const go: ApprovalPlanStep = {
      key: 'apply',
      kind: 'approval',
      prompt: '继续吗？',
      approver: { kind: 'requester' },
    };
    // GO19a-2: a checkpoint says what changed in it, as a Worker's step does.
    const byGate: ApprovalPlanStep = {
      ...go,
      prompt: '真的继续吗？',
      approver: { kind: 'gate', gatekeeperId: GATE },
      timeoutSeconds: 4 * 3600,
      dependsOn: ['fetch'],
    };
    expect(texts(stepFieldChanges(go, byGate))).toEqual([
      '改问「真的继续吗？」（原来问「继续吗？」）',
      expect.stringMatching(/^改由请求人以外、能审批门「.+」动作的人决定（原来是请求人）$/),
      '最多等 24 小时 → 4 小时',
      `前置步骤加上 ${'fetch'}`,
    ]);
    // A long question changed past what a line shows: both start before the change.
    const long = `${'核对'.repeat(60)}，先问。`;
    expect(
      texts(
        stepFieldChanges(
          { ...go, prompt: long },
          { ...go, prompt: long.replace('先问', '不用问了') },
        ),
      ),
    ).toEqual([
      expect.stringMatching(/^改问「…[核对]+，不用问了。」（原来问「…[核对]+，先问。」）$/),
    ]);
    // Characters that cannot be seen, right before the change, do not push it out of the line.
    const unseen = `${'核对'.repeat(60)}${'\u200b'.repeat(20)}先问。`;
    expect(
      texts(
        stepFieldChanges(
          { ...go, prompt: unseen },
          { ...go, prompt: unseen.replace('先问', '不用问了') },
        ),
      ),
    ).toEqual([expect.stringMatching(/不用问了。」（原来问「….*先问。」）$/)]);
    expect(
      texts(stepFieldChanges({ ...go, prompt: '好吗？\n看' }, { ...go, prompt: '好吗？ 看' })),
    ).toEqual(['问题只改了换行']);
    expect(stepFieldChanges(go, { ...go })).toEqual([]);
    expect(stepFieldChanges(go, { ...go, timeoutSeconds: 24 * 3600 })).toEqual([]);
    const act: PlanStep = {
      key: 'apply',
      kind: 'operation',
      operation: { gatekeeperId: GATE, name: 'cert.replace' },
    };
    expect(texts(stepFieldChanges(go, act))).toEqual(['从检查点改成动作步']);
    expect(texts(stepFieldChanges(step(), act), en)).toEqual([
      'Kind of step: worker step → action step',
    ]);
  });

  it('GO19b: an action says what it runs instead, and each param that changed with its values', () => {
    const act: OperationPlanStep = {
      key: 'act',
      kind: 'operation',
      operation: { gatekeeperId: GATE, name: 'cert.replace', digest: `sha256:${'a'.repeat(64)}` },
      params: { host: 'web-1', force: true, token: 'plain' },
      bindings: [{ to: 'serial', from: 'fetch', path: 'serial' }],
      dependsOn: ['fetch'],
    };
    expect(stepFieldChanges(act, { ...act })).toEqual([]);
    const changed: OperationPlanStep = {
      ...act,
      params: { host: 'web-2', token: 'other', note: 'x'.repeat(200) },
      bindings: [],
      maxAttempts: 1,
    };
    const lines = texts(stepFieldChanges(act, changed));
    expect(lines).toEqual([
      '去掉参数 force（原来是 true）',
      '参数 host："web-1" → "web-2"',
      expect.stringMatching(/^加上参数 note："x+…x+"$/),
      // A value under a name that reads as a credential's is never said.
      '参数 token 改了（值被遮住或太长，这里看不出差别）',
      expect.stringContaining('serial'),
      '最多尝试次数 3 → 1',
    ]);
    const { name } = act.operation;
    expect(
      texts(stepFieldChanges(act, { ...act, operation: { gatekeeperId: GATE, name } })),
    ).toEqual(['换成这个动作后来发布的定义']);
    expect(
      texts(
        stepFieldChanges(act, { ...act, operation: { gatekeeperId: GATE, name: 'cert.revoke' } }),
      ),
    ).toEqual([
      '改为执行门「cert-gate」上的 cert.revoke（原来是门「cert-gate」上的 cert.replace）',
    ]);
  });

  const act = (params: Record<string, unknown>): OperationPlanStep => ({
    key: 'act',
    kind: 'operation',
    operation: { gatekeeperId: GATE, name: 'cert.replace' },
    params,
  });
  const params = (before: Record<string, unknown>, after: Record<string, unknown>) =>
    texts(stepFieldChanges(act(before), act(after)));

  it('GO19b: a param goes by its own name, whatever it is called', () => {
    expect(params({}, { constructor: 'a', toString: 1 })).toEqual([
      '加上参数 constructor："a"',
      '加上参数 toString：1',
    ]);
    expect(params({ valueOf: 'a' }, { hasOwnProperty: 'b' })).toEqual([
      '加上参数 hasOwnProperty："b"',
      '去掉参数 valueOf（原来是 "a"）',
    ]);
    expect(params({}, JSON.parse('{"__proto__":"a"}'))).toEqual(['加上参数 __proto__："a"']);
  });

  it('GO19b: a param’s name is shown as its value is: quoted, clipped, nothing unseen in it', () => {
    const name = 'note"；参数 host："web-1" → "web-2';
    const quoted = '"note\\"；参数 host：\\"web-1\\" → \\"web-2"';
    expect(params({}, { [name]: 1 })).toEqual([`加上参数 ${quoted}：1`]);
    expect(params({ [name]: 1 }, {})).toEqual([`去掉参数 ${quoted}（原来是 1）`]);
    expect(params({ [name]: 1 }, { [name]: 2 })).toEqual([`参数 ${quoted}：1 → 2`]);
    const long = `${'x'.repeat(300)} `;
    expect(params({ [name]: `a${long}b` }, { [name]: `a${long}c${long}b` })[0]).toContain(
      `参数 ${quoted}`,
    );
    const same = 'y'.repeat(300);
    expect(params({ [name]: `${same}1${same}` }, { [name]: `${same}2${same}` })).toEqual([
      `参数 ${quoted} 改了（值被遮住或太长，这里看不出差别）`,
    ]);
    expect(params({}, { 'a\u202eb': 1 })).toEqual(['加上参数 "a\\u{202E}b"：1']);
    expect(params({}, { ['n'.repeat(5000)]: 1 })[0]?.length).toBeLessThan(120);
    // So is a place in a Worker's input, which is a name of the same hand.
    expect(
      texts(stepFieldChanges(step({ input: {} }), step({ input: { 'a b': 1, 'c.d': 2 } }))),
    ).toEqual([expect.stringMatching(/^输入改了："a b"、c\.d$/)]);
  });

  it('GO19b: what a param’s value holds unseen is shown, and its keys in another order are no change', () => {
    expect(params({}, { host: 'a\u202eb' })).toEqual(['加上参数 host："a\\u{202E}b"']);
    expect(params({ at: { a: 1, b: 2 } }, { at: { b: 2, a: 1 } })).toEqual([]);
  });

  it('joins a step’s changes into one line for a confirm', () => {
    const [change] = planStepDiff(
      plan(step({ filesFrom: ['fetch'] })),
      plan(step({ filesFrom: ['side', 'fetch-2'], spec: { model: 'model-b' } })),
    );
    expect(change && stepChangeLine(change, names, zh)).toBe(
      '模型设为 model-b（原来沿用 Worker 定义）；改读 side、fetch-2 留下的文件（原来读 fetch）',
    );
    expect(change && stepChangeLine(change, names, en)).toBe(
      'Model set to model-b (the Worker’s own before); Reads the files left by side, fetch-2 instead (was fetch)',
    );
  });
});
