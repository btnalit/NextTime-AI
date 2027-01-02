import { TRIGGER_PROMPT_BUDGET_DEFAULT, TRIGGER_PROMPT_MAX_CHARS } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import { PROCEDURE_ID, procedureRow, trigger } from './trigger-fixtures.test-helpers.js';
import {
  budgetProblemText,
  budgetText,
  fieldOfTriggerProblem,
  holdsPlatformBudget,
  newTriggerForm,
  parametersTemplate,
  parsedParameters,
  procedureChoices,
  procedureNoPlanLabel,
  procedureParameterFields,
  readTriggerForm,
  sameSchedule,
  triggerChange,
  triggerFormFrom,
  triggerFormProblem,
} from './trigger-form.js';

const zh: Translate = (text) => text;

const OTHER_PROCEDURE = '00000000-0000-4000-8000-000000000092';

/** A new form, filled in as a person would before 建好并生效. */
function filled(overrides: Partial<ReturnType<typeof newTriggerForm>> = {}) {
  return {
    ...newTriggerForm('Asia/Shanghai'),
    name: '每日巡检',
    procedureId: PROCEDURE_ID,
    ...overrides,
  };
}

/** A new 「一段话」 form, filled in. */
function sentence(overrides: Partial<ReturnType<typeof newTriggerForm>> = {}) {
  return {
    ...newTriggerForm('Asia/Shanghai', 'prompt'),
    name: '磁盘巡检',
    promptText: '看一下各主机的磁盘使用，超过 80% 的列出来',
    ...overrides,
  };
}

const PROMPT_ACTION = {
  kind: 'prompt',
  text: '看一下各主机的磁盘使用',
  workerDefinitionId: '00000000-0000-4000-8000-0000000000f9',
  workerVersion: 1,
} as const;

/** The definition a form makes; the test fails here when it makes none. */
function definitionOf(
  values: ReturnType<typeof newTriggerForm>,
  options: Parameters<typeof readTriggerForm>[2] = {},
) {
  const { definition, missing } = readTriggerForm(values, zh, options);
  if (definition === null) throw new Error(`the form is incomplete: ${missing.join(', ')}`);
  return definition;
}

describe('reading the form', () => {
  it('a new form starts daily at 09:00 in the reader’s zone, not read-only, and asks for a name and a Procedure', () => {
    const values = newTriggerForm('America/Los_Angeles');
    expect(values).toMatchObject({
      scheduleKind: 'cron',
      expression: '0 9 * * *',
      timezone: 'America/Los_Angeles',
      readOnly: false,
      pauseAfterFailures: '3',
    });
    const read = readTriggerForm(values, zh);
    expect(read.definition).toBeNull();
    expect(read.missing).toEqual(['填写名字', '选择流程']);
    expect(Object.keys(read.errors)).toEqual(['name', 'procedure']);
    // The schedule is whole on its own, so the preview can already show it.
    expect(read.schedule).toEqual({
      kind: 'cron',
      expression: '0 9 * * *',
      timezone: 'America/Los_Angeles',
    });
  });

  it('a complete form makes the definition create_trigger takes: minutes become seconds, no parameters sent when empty', () => {
    const read = readTriggerForm(filled({ name: '  每日巡检  ', maxWallClockMinutes: '1.5' }), zh);
    expect(read.missing).toEqual([]);
    expect(read.definition).toEqual({
      name: '每日巡检',
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
      action: { kind: 'procedure', procedureId: PROCEDURE_ID },
      readOnly: false,
      budget: { maxTokens: 100000, maxSteps: 10, maxRevisions: 0, maxWallClockSeconds: 90 },
      pauseAfterFailures: 3,
    });
  });

  it('parameters go as the JSON object written; anything else is refused on the field', () => {
    expect(
      readTriggerForm(filled({ parameters: '{"region": "cn"}' }), zh).definition?.action,
    ).toEqual({ kind: 'procedure', procedureId: PROCEDURE_ID, parameters: { region: 'cn' } });
    for (const text of ['["cn"]', '"cn"', '{region: cn}', 'null']) {
      const read = readTriggerForm(filled({ parameters: text }), zh);
      expect(read.definition).toBeNull();
      expect(read.errors.parameters).toMatch(/JSON 对象/);
      expect(read.missing).toEqual(['改正参数']);
    }
    expect(parsedParameters('   ')).toBeUndefined();
    expect(parsedParameters('{}')).toEqual({});
  });

  it('a once schedule is its wall time in the zone; ends-at on a cron one is read the same way', () => {
    expect(
      readTriggerForm(filled({ scheduleKind: 'once', at: '2026-12-05T09:00' }), zh).schedule,
    ).toEqual({ kind: 'once', at: '2026-12-05T01:00:00.000Z', timezone: 'Asia/Shanghai' });
    expect(readTriggerForm(filled({ scheduleKind: 'once' }), zh).missing).toEqual(['选择运行时间']);
    expect(readTriggerForm(filled({ endsAt: '2027-01-01T00:00' }), zh).schedule).toEqual({
      kind: 'cron',
      expression: '0 9 * * *',
      timezone: 'Asia/Shanghai',
      endsAt: '2026-12-31T16:00:00.000Z',
    });
  });

  it('says what is wrong with the schedule, the budget and the failures, in the order of the form', () => {
    const read = readTriggerForm(
      filled({
        expression: '0 9 * *',
        timezone: 'Mars/Olympus',
        maxSteps: '0',
        pauseAfterFailures: '11',
      }),
      zh,
    );
    expect(read.schedule).toBeNull();
    expect(read.definition).toBeNull();
    expect(read.missing).toEqual([
      '改正时区',
      '改正 cron 表达式',
      '改正每次运行的预算',
      '改正连续失败次数',
    ]);
    expect(read.errors.expression).toBe('cron 表达式有五段（分 时 日 月 星期），这个有 4 段');
    expect(read.errors.timezone).toMatch(/IANA/);
  });
});

describe('a form that hands over a sentence (TR3b)', () => {
  it('asks for the sentence, not a Procedure, and sends no budget and no read-only flag: the kernel gives the platform’s, read-only', () => {
    const blank = readTriggerForm(sentence({ promptText: ' \n ' }), zh);
    expect(blank.definition).toBeNull();
    expect(blank.missing).toEqual(['写这段话']);
    expect(Object.keys(blank.errors)).toEqual(['prompt']);
    expect(definitionOf(sentence())).toEqual({
      name: '磁盘巡检',
      schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
      action: { kind: 'prompt', text: '看一下各主机的磁盘使用，超过 80% 的列出来' },
      pauseAfterFailures: 3,
    });
  });

  it('a sentence longer than the kernel takes is refused on its field', () => {
    const read = readTriggerForm(
      sentence({ promptText: 'x'.repeat(TRIGGER_PROMPT_MAX_CHARS + 1) }),
      zh,
    );
    expect(read.definition).toBeNull();
    expect(read.errors.prompt).toBe(
      `最多 ${TRIGGER_PROMPT_MAX_CHARS} 个字符，现在 ${TRIGGER_PROMPT_MAX_CHARS + 1} 个`,
    );
    expect(read.missing).toEqual(['缩短这段话']);
  });

  it('a lowered budget goes whole; one above the platform’s ceiling is refused field by field, once the ceiling is known', () => {
    const lowered = sentence({
      promptBudgetDefault: false,
      maxTokens: '50000',
      maxSteps: '2',
      maxRevisions: '0',
      maxWallClockMinutes: '10',
    });
    expect(definitionOf(lowered, { promptCeiling: TRIGGER_PROMPT_BUDGET_DEFAULT }).budget).toEqual({
      maxTokens: 50000,
      maxSteps: 2,
      maxRevisions: 0,
      maxWallClockSeconds: 600,
    });
    const over = { ...lowered, maxTokens: '300000', maxWallClockMinutes: '45' };
    const read = readTriggerForm(over, zh, { promptCeiling: TRIGGER_PROMPT_BUDGET_DEFAULT });
    expect(read.definition).toBeNull();
    expect(read.errors.budget).toBe(
      '不能超过平台给「一段话」定的上限：Token 最多 200000、用时最多 30 分钟',
    );
    expect(read.missing).toEqual(['调低每次运行的预算']);
    // Before the kernel said the ceiling, the kernel decides.
    expect(readTriggerForm(over, zh).definition?.budget?.maxTokens).toBe(300000);
    expect(budgetText(TRIGGER_PROMPT_BUDGET_DEFAULT, zh)).toBe(
      'Token 200000、步骤尝试 3、计划修订 0、用时 30 分钟',
    );
  });

  it('a 「一段话」 scheduled task reads back as one, with its own budget to keep or lower', () => {
    const current = trigger({
      action: PROMPT_ACTION,
      readOnly: true,
      budget: { maxTokens: 50000, maxSteps: 2, maxRevisions: 0, maxWallClockSeconds: 600 },
    });
    const values = triggerFormFrom(current);
    expect(values).toMatchObject({
      actionKind: 'prompt',
      promptText: '看一下各主机的磁盘使用',
      promptBudgetDefault: false,
      maxTokens: '50000',
      maxWallClockMinutes: '10',
    });
    expect(triggerChange(current, definitionOf(values), false)).toEqual({});
    // Taking the platform's again names it: a change without a budget keeps the stored one.
    const platform = { ...values, promptBudgetDefault: true };
    const waiting = readTriggerForm(platform, zh, { editing: true });
    expect(waiting.definition).toBeNull();
    expect(waiting.missing).toEqual(['等平台的预算读出来']);
    expect(
      triggerChange(
        current,
        definitionOf(platform, { editing: true, promptCeiling: TRIGGER_PROMPT_BUDGET_DEFAULT }),
        false,
      ),
    ).toEqual({ budget: TRIGGER_PROMPT_BUDGET_DEFAULT });
  });

  it('one that holds the platform’s budget as it is now reads as taking it, until the person touches it (#1724 UX)', () => {
    const atPlatform = trigger({
      action: PROMPT_ACTION,
      readOnly: true,
      budget: TRIGGER_PROMPT_BUDGET_DEFAULT,
    });
    const values = triggerFormFrom(atPlatform);
    expect(values.promptBudgetDefault).toBe(false);
    expect(holdsPlatformBudget(values, atPlatform.budget, TRIGGER_PROMPT_BUDGET_DEFAULT)).toBe(
      true,
    );
    // Ticked, it changes nothing: it names the platform's, which is what it holds.
    expect(
      triggerChange(
        atPlatform,
        definitionOf(
          { ...values, promptBudgetDefault: true },
          { editing: true, promptCeiling: TRIGGER_PROMPT_BUDGET_DEFAULT },
        ),
        false,
      ),
    ).toEqual({});

    // The platform's moved on since, a field the person changed, or a Procedure's: their own.
    const lowered = { ...TRIGGER_PROMPT_BUDGET_DEFAULT, maxSteps: 2 };
    expect(holdsPlatformBudget(values, atPlatform.budget, lowered)).toBe(false);
    expect(
      holdsPlatformBudget(
        { ...values, maxSteps: '2' },
        atPlatform.budget,
        TRIGGER_PROMPT_BUDGET_DEFAULT,
      ),
    ).toBe(false);
    expect(
      holdsPlatformBudget(
        { ...values, actionKind: 'procedure' },
        atPlatform.budget,
        TRIGGER_PROMPT_BUDGET_DEFAULT,
      ),
    ).toBe(false);
  });
});

describe('what a change sends', () => {
  it('the form of a scheduled task as it is changes nothing', () => {
    const current = trigger({
      schedule: {
        kind: 'cron',
        expression: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        endsAt: '2026-12-31T16:00:00.000Z',
      },
      action: {
        kind: 'procedure',
        procedureId: PROCEDURE_ID,
        version: 2,
        procedureName: '巡检',
        parameters: { region: 'cn', hosts: ['a', 'b'] },
      },
      budget: { maxTokens: 5000, maxSteps: 3, maxRevisions: 1, maxWallClockSeconds: 5400 },
    });
    const values = triggerFormFrom(current);
    expect(values).toMatchObject({ endsAt: '2027-01-01T00:00', maxWallClockMinutes: '90' });
    expect(triggerChange(current, definitionOf(values), false)).toEqual({});
  });

  it('only the fields that changed, each whole; the same Procedure keeps the version it pinned', () => {
    const current = trigger();
    const definition = definitionOf({
      ...triggerFormFrom(current),
      name: '每晚巡检',
      parameters: '{"region": "us"}',
      maxSteps: '4',
    });
    expect(triggerChange(current, definition, false)).toEqual({
      name: '每晚巡检',
      action: {
        kind: 'procedure',
        procedureId: PROCEDURE_ID,
        version: 2,
        parameters: { region: 'us' },
      },
      budget: { maxTokens: 100000, maxSteps: 4, maxRevisions: 0, maxWallClockSeconds: 3600 },
    });
  });

  it('moving to the latest version, or to another Procedure, leaves the version to the kernel', () => {
    const current = trigger();
    const same = definitionOf(triggerFormFrom(current));
    expect(triggerChange(current, same, true)).toEqual({
      action: { kind: 'procedure', procedureId: PROCEDURE_ID },
    });
    const other = definitionOf({ ...triggerFormFrom(current), procedureId: OTHER_PROCEDURE });
    expect(triggerChange(current, other, false)).toEqual({
      action: { kind: 'procedure', procedureId: OTHER_PROCEDURE },
    });
  });

  it('a sentence goes when its text changed, and always while the Worker it pinned is gone (saving re-pins)', () => {
    const current = trigger({ action: PROMPT_ACTION, readOnly: true });
    const values = triggerFormFrom(current);
    expect(
      triggerChange(current, definitionOf({ ...values, promptText: '只看根分区' }), false),
    ).toEqual({ action: { kind: 'prompt', text: '只看根分区' } });
    const gone = trigger({
      action: PROMPT_ACTION,
      readOnly: true,
      status: 'paused',
      pauseReason: 'procedure_unpublished',
    });
    expect(triggerChange(gone, definitionOf(triggerFormFrom(gone)), false)).toEqual({
      action: { kind: 'prompt', text: '看一下各主机的磁盘使用' },
    });
  });

  it('a Procedure’s task made a sentence takes the platform’s budget; a sentence made a Procedure names its budget in the same call', () => {
    const procedure = trigger();
    const toSentence = definitionOf({
      ...triggerFormFrom(procedure),
      actionKind: 'prompt',
      promptText: '看一下磁盘',
    });
    expect(triggerChange(procedure, toSentence, false)).toEqual({
      action: { kind: 'prompt', text: '看一下磁盘' },
    });
    const prompt = trigger({ action: PROMPT_ACTION, readOnly: true });
    const toProcedure = definitionOf({
      ...triggerFormFrom(prompt),
      actionKind: 'procedure',
      procedureId: PROCEDURE_ID,
    });
    expect(triggerChange(prompt, toProcedure, false)).toEqual({
      action: { kind: 'procedure', procedureId: PROCEDURE_ID },
      budget: prompt.budget,
    });
  });

  it('a schedule written with other spacing, or the same instant spelt differently, is the same', () => {
    const at = { kind: 'once' as const, at: '2026-12-05T01:00:00.000Z', timezone: 'UTC' };
    expect(sameSchedule(at, { ...at, at: '2026-12-05T01:00:00Z' })).toBe(true);
    const cron = { kind: 'cron' as const, expression: '0 9 * * *', timezone: 'UTC' };
    expect(sameSchedule(cron, { ...cron, expression: ' 0  9 * * * ' })).toBe(true);
    expect(sameSchedule(cron, { ...cron, timezone: 'Asia/Shanghai' })).toBe(false);
    expect(sameSchedule(cron, at)).toBe(false);
  });
});

describe('Procedures the form offers', () => {
  it('each family’s latest published version, by name; a draft offers the version in use, nothing else is offered', () => {
    const choices = procedureChoices([
      procedureRow({ id: 'p-b', name: 'Backup', version: 1 }),
      procedureRow({ id: 'p-b', name: 'Backup', version: 3 }),
      procedureRow({
        id: 'p-a',
        name: 'Audit',
        version: 5,
        status: 'draft',
        inUse: procedureRow({ id: 'p-a', name: 'Audit', version: 4 }),
      }),
      procedureRow({ id: 'p-c', name: '草稿', version: 1, status: 'draft' }),
      procedureRow({ id: 'p-d', name: '旧的', version: 2, status: 'deprecated' }),
    ]);
    expect(choices.map((choice) => [choice.id, choice.version])).toEqual([
      ['p-a', 4],
      ['p-b', 3],
    ]);
  });

  it('says which make no goal, by the kernel’s rule: nothing that runs, or an action it cannot call (#1718 UX P2, GO19b)', () => {
    const worker = {
      kind: 'worker',
      definitionId: '00000000-0000-4000-8000-0000000000f9',
      version: 1,
    } as const;
    const acts = {
      kind: 'operation',
      gatekeeperId: '00000000-0000-4000-8000-0000000000aa',
      operationName: 'svc.restart',
    } as const;
    const choices = procedureChoices([
      procedureRow({
        id: 'p-a',
        name: 'A',
        steps: [worker, { kind: 'verify', description: '看一眼' }],
      }),
      procedureRow({
        id: 'p-b',
        name: 'B',
        steps: [worker, { kind: 'approval', description: '批' }],
      }),
      procedureRow({ id: 'p-c', name: 'C', steps: [{ kind: 'verify', description: '看一眼' }] }),
      procedureRow({
        id: 'p-d',
        name: 'D',
        steps: [acts],
        operations: [{ stepIndex: 0, operationVersion: 3, acts: true }],
      }),
      procedureRow({ id: 'p-e', name: 'E', steps: [acts], operations: null }),
      procedureRow({ id: 'p-f', name: 'F', steps: [acts], operations: [] }),
      procedureRow({
        id: 'p-g',
        name: 'G',
        steps: [acts],
        operations: [{ stepIndex: 0, operationVersion: 3, acts: false }],
      }),
    ]);
    expect(choices.map((choice) => [choice.id, choice.noPlan?.reason ?? null])).toEqual([
      ['p-a', null],
      ['p-b', null],
      ['p-c', 'no_step'],
      ['p-d', null],
      ['p-e', 'not_recorded'],
      ['p-f', 'unreadable'],
      ['p-g', 'only_looks'],
    ]);
    // Each plan step's key, to name it by its place (#1720 UX P3).
    expect([...(choices[1]?.stepNumbers ?? [])]).toEqual([
      ['step-1', 1],
      ['step-2', 2],
    ]);
    expect(
      choices.flatMap((choice) => (choice.noPlan ? [procedureNoPlanLabel(choice.noPlan, zh)] : [])),
    ).toEqual([
      '没有运行 Worker 或执行动作的步骤，不能定时运行',
      '要先发布新版本，才能定时运行',
      '要先改正动作再发布新版本，才能定时运行',
      '有只查看的动作步骤，不能定时运行',
    ]);
  });

  it('lists the start parameters a Procedure asks for, and a template of the required ones', () => {
    const fields = procedureParameterFields({
      type: 'object',
      properties: {
        region: { type: 'string', description: ' 区域 ' },
        count: { type: 'integer' },
        dryRun: { type: ['boolean', 'null'] },
        note: {},
      },
      required: ['region', 'count', 'dryRun'],
    });
    expect(fields).toEqual([
      { name: 'region', type: 'string', required: true, description: '区域' },
      { name: 'count', type: 'integer', required: true, description: null },
      { name: 'dryRun', type: 'boolean | null', required: true, description: null },
      { name: 'note', type: null, required: false, description: null },
    ]);
    expect(JSON.parse(parametersTemplate(fields))).toEqual({ region: '', count: 0, dryRun: false });
    expect(procedureParameterFields(null)).toEqual([]);
    expect(parametersTemplate([])).toBe('{}');
  });
});

describe('fieldOfTriggerProblem', () => {
  it('puts each kernel problem on the field it is about', () => {
    expect(fieldOfTriggerProblem('schedule.expression: cannot be read')).toBe('expression');
    expect(fieldOfTriggerProblem('schedule.timezone: unknown')).toBe('timezone');
    expect(fieldOfTriggerProblem('schedule.endsAt: in the past')).toBe('endsAt');
    expect(fieldOfTriggerProblem('schedule.at: in the past')).toBe('at');
    expect(fieldOfTriggerProblem('schedule: runs more often than every 15 minutes')).toBe(
      'schedule',
    );
    expect(fieldOfTriggerProblem('action.parameters.region: required')).toBe('parameters');
    expect(fieldOfTriggerProblem('action.procedureId: not published')).toBe('procedure');
    expect(fieldOfTriggerProblem('action.text: says nothing')).toBe('prompt');
    expect(fieldOfTriggerProblem('budget: above the workspace limit')).toBe('budget');
    expect(fieldOfTriggerProblem('name: too long')).toBe('name');
    expect(fieldOfTriggerProblem('pauseAfterFailures: above 10')).toBe('pauseAfterFailures');
    expect(fieldOfTriggerProblem('something else entirely')).toBeNull();
  });
});

describe('triggerFormProblem (#1718 UX P2)', () => {
  it('words what making a goal of the Procedure was refused for, and keeps the kernel’s text only where it names an id', () => {
    expect(
      triggerFormProblem(
        'Procedure step 2 calls "svc.restart", and this version of the Procedure does not record which definition of it — publish a new version of the Procedure',
        zh,
      ),
    ).toEqual({
      text: '不能用这个版本生成目标：它发布时还没有记录第 2 步（svc.restart）用的是动作的哪个定义。发布一个新版本就会记下来。',
      raw: null,
    });
    expect(
      triggerFormProblem(
        "the Procedure has no step that runs a Worker or takes an action — a goal's plan has at least one",
        zh,
      ),
    ).toEqual({
      text: '不能用这个流程生成目标：它没有运行 Worker 或执行动作的步骤。',
      raw: null,
    });
    const known = { steps: [], stepNumbers: new Map([['act', 2]]) };
    // GO19b: an action of a run that may only read; one whose definition was replaced since.
    expect(
      triggerFormProblem(
        'step "act": a read-only run takes no action — leave its operation steps out',
        zh,
        known,
      ),
    ).toEqual({
      text: '这个流程的第 2 步会执行动作，「每次运行只读」的定时任务不能用它：取消勾选，或者换一个流程',
      raw: null,
    });
    expect(
      triggerFormProblem(
        'step "act": operation: "svc.restart" on Gatekeeper 00000000-0000-4000-8000-0000000000aa is no longer published in the definition this version of the Procedure was published with — publish a new version of the Procedure to call the one published now',
        zh,
        known,
      ).text,
    ).toBe('这个流程的第 2 步的动作在这个流程发布之后换过定义：先发布这个流程的新版本，再选它');
    const missing =
      'step "fetch": WorkerDefinition 00000000-0000-4000-8000-0000000000f9@1 does not exist';
    // Named by its place in the chosen Procedure, not its plan key (#1720 UX P3).
    expect(
      triggerFormProblem(missing, zh, { steps: [], stepNumbers: new Map([['fetch', 3]]) }),
    ).toEqual({
      text: '这个流程的第 3 步要运行的 Worker 版本在这个工作区里没有：换一个流程，或先在「能力目录」里把那个 Worker 发布出来',
      raw: missing,
    });
    // Without the Procedure's steps, its key is all there is.
    expect(triggerFormProblem(missing, zh).text).toBe(
      '流程的步骤 fetch 要运行的 Worker 版本在这个工作区里没有：换一个流程，或先在「能力目录」里把那个 Worker 发布出来',
    );
    expect(triggerFormProblem(missing, zh).text).not.toContain('0000');
    // RS2 (I-BL3): it acts, and every check says it holds already.
    const held =
      'acceptance[0] "up": every check the platform makes says intent "hold", so none can tell whether the work was done, and step "restart" can act on something outside the platform — give one that expects a change';
    const holdOnly = triggerFormProblem(held, zh, {
      steps: [],
      stepNumbers: new Map([['restart', 1]]),
    });
    expect(holdOnly.raw).toBeNull();
    expect(holdOnly.text).toMatch(
      /^这个流程现在不能这样定时运行：平台做的检查每一条都是「要求保持」，第 1 步却会动手.*或者勾选「每次运行只读」。$/,
    );
    // An action takes no read-only run, so ticking it is not offered.
    expect(
      triggerFormProblem(held, zh, {
        steps: [
          {
            kind: 'operation',
            gatekeeperId: '00000000-0000-4000-8000-0000000000aa',
            operationName: 'svc.restart',
          },
        ],
        stepNumbers: new Map([['restart', 1]]),
      }).text,
    ).toMatch(/先改流程再选它。$/);
    expect(triggerFormProblem('something new', zh)).toEqual({
      text: '这个流程现在建不成目标',
      raw: 'something new',
    });
  });
});

describe('budgetProblemText (TR3b)', () => {
  it('words the platform’s ceiling for a sentence and its read-only rule; anything else as written', () => {
    expect(
      budgetProblemText(
        "budget.maxWallClockSeconds: at most 1800 for a scheduled task that hands a sentence to the read-only Worker (the platform's ceiling)",
        zh,
      ),
    ).toBe('用时最多 30 分钟：这是平台给「一段话」定的上限');
    expect(
      budgetProblemText(
        "budget.maxTokens: at most 200000 for a scheduled task that hands a sentence to the read-only Worker (the platform's ceiling)",
        zh,
      ),
    ).toBe('Token 最多 200000：这是平台给「一段话」定的上限');
    expect(budgetProblemText('readOnly: a prompt trigger is always read-only', zh)).toBe(
      '「一段话」的运行总是只读',
    );
    const en: Translate = (_zh, english) => english;
    expect(
      budgetProblemText(
        "budget.maxWallClockSeconds: at most 1800 for a scheduled task that hands a sentence to the read-only Worker (the platform's ceiling)",
        en,
      ),
    ).toBe('The platform’s ceiling for a sentence: at most 30 minutes wall clock');
    expect(budgetProblemText('readOnly: a prompt trigger is always read-only', en)).toBe(
      'A sentence’s run is always read-only',
    );
    expect(budgetProblemText('budget: above the workspace limit', zh)).toBe(
      'budget: above the workspace limit',
    );
  });
});
