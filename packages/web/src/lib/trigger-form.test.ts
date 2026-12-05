import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import { PROCEDURE_ID, procedureRow, trigger } from './trigger-fixtures.test-helpers.js';
import {
  fieldOfTriggerProblem,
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

/** The definition a form makes; the test fails here when it makes none. */
function definitionOf(values: ReturnType<typeof newTriggerForm>) {
  const { definition, missing } = readTriggerForm(values, zh);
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

  it('a 「一段话」 scheduled task is changed without a Procedure', () => {
    const read = readTriggerForm(filled({ procedureId: '' }), zh, { procedureRequired: false });
    expect(read.errors.procedure).toBeUndefined();
    expect(read.definition).not.toBeNull();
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

  it('says which make no goal, by the kernel’s rule: an operation or approval step, or no Worker step (#1718 UX P2)', () => {
    const worker = {
      kind: 'worker',
      definitionId: '00000000-0000-4000-8000-0000000000f9',
      version: 1,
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
    ]);
    expect(choices.map((choice) => [choice.id, choice.noPlan])).toEqual([
      ['p-a', null],
      ['p-b', 'manual_step'],
      ['p-c', 'no_worker'],
    ]);
    expect(procedureNoPlanLabel('manual_step', zh)).toBe('有门操作或审批步骤，不能定时运行');
    expect(procedureNoPlanLabel('no_worker', zh)).toBe('没有 Worker 步骤，不能定时运行');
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
        "Procedure step 2 is an operation step — a goal's plan runs Workers and checks their work, so a Procedure with an operation step makes no plan",
        zh,
      ),
    ).toEqual({
      text: '这个流程的第 2 步是门操作步骤：这种流程只能由人照着做，建不成目标，不能定时运行',
      raw: null,
    });
    expect(
      triggerFormProblem(
        "Procedure step 1 is an approval step — a goal's plan runs Workers and checks their work, so a Procedure with an approval step makes no plan",
        zh,
      ).text,
    ).toBe('这个流程的第 1 步是审批步骤：这种流程只能由人照着做，建不成目标，不能定时运行');
    expect(
      triggerFormProblem(
        "the Procedure has no worker step — a goal's plan runs at least one Worker",
        zh,
      ),
    ).toEqual({
      text: '这个流程没有 Worker 步骤：目标的计划至少要运行一个 Worker，所以它不能定时运行',
      raw: null,
    });
    const missing =
      'step "step-3": WorkerDefinition 00000000-0000-4000-8000-0000000000f9@1 does not exist';
    expect(triggerFormProblem(missing, zh)).toEqual({
      text: '流程的步骤 step-3 要运行的 Worker 版本在这个工作区里没有：换一个流程，或先在「能力目录」里把那个 Worker 发布出来',
      raw: missing,
    });
    expect(triggerFormProblem(missing, zh).text).not.toContain('0000');
    expect(triggerFormProblem('something new', zh)).toEqual({
      text: '这个流程现在建不成目标',
      raw: 'something new',
    });
  });
});
