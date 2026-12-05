import {
  type GoalBudget,
  type ProcedureSummaryWire,
  TRIGGER_CRON_EXPRESSION_MAX_CHARS,
  TRIGGER_NAME_MAX_CHARS,
  TRIGGER_PAUSE_AFTER_FAILURES_DEFAULT,
  TRIGGER_PAUSE_AFTER_FAILURES_MAX,
  TRIGGER_TIMEZONE_MAX_CHARS,
  type TriggerActionParams,
  type TriggerDefinitionParams,
  type TriggerSchedule,
  type TriggerWire,
  isOutputJsonValue,
} from '@nexttime/shared';
import type { Translate } from './i18n.js';
import {
  parsedProcedureParameters,
  parsedProcedureSteps,
  procedureNoPlanReason,
} from './procedure-template.js';
import { instantToZonedWallTime, zonedWallTimeToInstant } from './triggers.js';

/**
 * lib/trigger-form (S11 TR2b, C-006): the scheduled task form's values, what they make
 * (`create_trigger`'s definition, `update_trigger`'s change) and what is wrong with them before the
 * kernel is asked. The kernel still decides every rule that needs it — a cron expression it cannot
 * read, the shortest interval, the Procedure's parameters, the plan they make
 * (`preview_trigger_schedule` says the schedule's first, the write the rest, `details.problems`);
 * this file only refuses what is plainly incomplete, so 保存 can say what is still needed.
 */

/** A field of the form, as a refusal or a problem lands on it. */
export type TriggerFormField =
  | 'name'
  | 'procedure'
  | 'parameters'
  | 'schedule'
  | 'expression'
  | 'timezone'
  | 'endsAt'
  | 'at'
  | 'readOnly'
  | 'budget'
  | 'pauseAfterFailures';

export type TriggerScheduleKind = TriggerSchedule['kind'];

/** What the form holds, as typed. Times are wall-clock times in `timezone` (`datetime-local`). */
export interface TriggerFormValues {
  readonly name: string;
  readonly procedureId: string;
  /** The parameters as JSON text; empty for none. */
  readonly parameters: string;
  readonly scheduleKind: TriggerScheduleKind;
  readonly expression: string;
  readonly timezone: string;
  /** cron: the last time it may run (optional). */
  readonly endsAt: string;
  /** once: the time it runs. */
  readonly at: string;
  readonly readOnly: boolean;
  readonly maxTokens: string;
  readonly maxSteps: string;
  readonly maxRevisions: string;
  readonly maxWallClockMinutes: string;
  readonly pauseAfterFailures: string;
}

/** A new scheduled task's starting values: every day at 09:00 in the reader's zone, read-only off
 *  (as the kernel's default), and a modest budget per run. */
export function newTriggerForm(timezone: string): TriggerFormValues {
  return {
    name: '',
    procedureId: '',
    parameters: '',
    scheduleKind: 'cron',
    expression: '0 9 * * *',
    timezone,
    endsAt: '',
    at: '',
    readOnly: false,
    maxTokens: '100000',
    maxSteps: '10',
    maxRevisions: '0',
    maxWallClockMinutes: '60',
    pauseAfterFailures: String(TRIGGER_PAUSE_AFTER_FAILURES_DEFAULT),
  };
}

/** The values that show a scheduled task as it is now (the revision in force). */
export function triggerFormFrom(trigger: TriggerWire): TriggerFormValues {
  const { schedule, action, budget } = trigger;
  return {
    name: trigger.name,
    procedureId: action.kind === 'procedure' ? action.procedureId : '',
    parameters:
      action.kind === 'procedure' && action.parameters !== null
        ? JSON.stringify(action.parameters, null, 2)
        : '',
    scheduleKind: schedule.kind,
    expression: schedule.kind === 'cron' ? schedule.expression : '0 9 * * *',
    timezone: schedule.timezone,
    endsAt:
      schedule.kind === 'cron' ? instantToZonedWallTime(schedule.endsAt, schedule.timezone) : '',
    at: schedule.kind === 'once' ? instantToZonedWallTime(schedule.at, schedule.timezone) : '',
    readOnly: trigger.readOnly,
    maxTokens: String(budget.maxTokens),
    maxSteps: String(budget.maxSteps),
    maxRevisions: String(budget.maxRevisions),
    maxWallClockMinutes: String(Number((budget.maxWallClockSeconds / 60).toFixed(2))),
    pauseAfterFailures: String(trigger.pauseAfterFailures),
  };
}

/** Whether this browser knows `timeZone` as a time zone name (the kernel decides which it
 *  accepts; a name the browser cannot read cannot be previewed here either). */
export function isTimeZone(timeZone: string): boolean {
  if (timeZone.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------------------------------------
// Procedures and their parameters
// -------------------------------------------------------------------------------------------

/** A Procedure a scheduled task may run: its latest published version. */
export interface ProcedureChoice {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly parameters: Readonly<Record<string, unknown>> | null;
  /** Why it makes no goal, so no scheduled task can run it (`procedureNoPlanReason`, the kernel's
   *  own rule in `goal/from-procedure.ts`); `null` when it makes one, or when that is not known. */
  readonly noPlan: 'manual_step' | 'no_worker' | null;
}

/**
 * The Procedures the form offers, by name: each family's latest published version — a published
 * row as it is, a draft row's `inUse` (the published version a goal made from it uses). A draft
 * with nothing published, or a deprecated one, cannot start a goal and is not offered.
 */
export function procedureChoices(items: readonly ProcedureSummaryWire[]): ProcedureChoice[] {
  const byId = new Map<string, ProcedureChoice>();
  for (const item of items) {
    const published =
      item.status === 'published' ? item : item.inUse?.status === 'published' ? item.inUse : null;
    if (published === null) continue;
    const known = byId.get(published.id);
    if (known !== undefined && known.version >= published.version) continue;
    byId.set(published.id, {
      id: published.id,
      name: published.name,
      version: published.version,
      parameters: published.parameters,
      noPlan: procedureNoPlanReason(parsedProcedureSteps(published.steps)),
    });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** One start parameter a Procedure asks for, from its parameters schema. */
export interface ProcedureParameterField {
  readonly name: string;
  readonly type: string | null;
  readonly required: boolean;
  readonly description: string | null;
}

export function procedureParameterFields(parameters: unknown): ProcedureParameterField[] {
  const schema = parsedProcedureParameters(parameters);
  if (!schema?.properties) return [];
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties).map(([name, property]) => ({
    name,
    type:
      property.type === undefined
        ? null
        : Array.isArray(property.type)
          ? property.type.join(' | ')
          : String(property.type),
    required: required.has(name),
    description: property.description?.trim() || null,
  }));
}

/** JSON with each parameter the Procedure requires, an empty value of its type, for a person to
 *  fill in — or `{}` when it requires none. */
export function parametersTemplate(fields: readonly ProcedureParameterField[]): string {
  const template: Record<string, unknown> = {};
  for (const field of fields) {
    if (!field.required) continue;
    const type = field.type?.split(' | ')[0] ?? null;
    template[field.name] =
      type === 'number' || type === 'integer'
        ? 0
        : type === 'boolean'
          ? false
          : type === 'array'
            ? []
            : type === 'object'
              ? {}
              : type === 'null'
                ? null
                : '';
  }
  return JSON.stringify(template, null, 2);
}

// -------------------------------------------------------------------------------------------
// Reading the form
// -------------------------------------------------------------------------------------------

/** What the form makes, and what is plainly wrong with it before the kernel is asked. */
export interface TriggerFormRead {
  readonly errors: Readonly<Partial<Record<TriggerFormField, string>>>;
  /** What 保存 still needs, in the order of the form, as the 「还需要」 line lists it. */
  readonly missing: readonly string[];
  /** The schedule when its own fields are complete (for the preview), else `null`. */
  readonly schedule: TriggerSchedule | null;
  /** The whole definition when nothing is wrong, else `null`. */
  readonly definition: TriggerDefinitionParams | null;
}

function wholeNumber(text: string, min: number, max = Number.MAX_SAFE_INTEGER): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/** A Procedure action's parameters, as `create_trigger` takes them. */
type ProcedureParameters = NonNullable<
  Extract<TriggerActionParams, { kind: 'procedure' }>['parameters']
>;

/** The parameters as written: `undefined` for none, `null` when they are not a JSON object. */
export function parsedParameters(text: string): ProcedureParameters | undefined | null {
  if (text.trim() === '') return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      isOutputJsonValue(value)
      ? (value as ProcedureParameters)
      : null;
  } catch {
    return null;
  }
}

function readSchedule(
  values: TriggerFormValues,
  t: Translate,
  errors: Partial<Record<TriggerFormField, string>>,
  missing: string[],
): TriggerSchedule | null {
  const timezone = values.timezone.trim();
  let ok = true;
  if (timezone === '') {
    errors.timezone = t('填写时区', 'Enter a time zone');
    missing.push(t('填写时区', 'enter a time zone'));
    ok = false;
  } else if (timezone.length > TRIGGER_TIMEZONE_MAX_CHARS || !isTimeZone(timezone)) {
    errors.timezone = t(
      '时区要写 IANA 名称，比如 Asia/Shanghai、America/Los_Angeles 或 UTC，不能写 +08:00 这样的偏移',
      'Use an IANA time zone name, like Asia/Shanghai, America/Los_Angeles or UTC, not an offset like +08:00',
    );
    missing.push(t('改正时区', 'fix the time zone'));
    ok = false;
  }

  if (values.scheduleKind === 'once') {
    if (values.at.trim() === '') {
      errors.at = t('选择运行时间', 'Choose when it runs');
      missing.push(t('选择运行时间', 'choose when it runs'));
      return null;
    }
    const at = ok ? zonedWallTimeToInstant(values.at, timezone) : null;
    if (ok && at === null) {
      errors.at = t('读不出这个时间', 'This time cannot be read');
      missing.push(t('改正运行时间', 'fix when it runs'));
    }
    return ok && at !== null ? { kind: 'once', at, timezone } : null;
  }

  const expression = values.expression.trim();
  if (expression === '') {
    errors.expression = t('填写 cron 表达式', 'Enter a cron expression');
    missing.push(t('填写 cron 表达式', 'enter a cron expression'));
    ok = false;
  } else if (expression.length > TRIGGER_CRON_EXPRESSION_MAX_CHARS) {
    errors.expression = t(
      `最多 ${TRIGGER_CRON_EXPRESSION_MAX_CHARS} 个字符`,
      `At most ${TRIGGER_CRON_EXPRESSION_MAX_CHARS} characters`,
    );
    missing.push(t('改正 cron 表达式', 'fix the cron expression'));
    ok = false;
  } else if (expression.split(/\s+/).length !== 5) {
    errors.expression = t(
      `cron 表达式有五段（分 时 日 月 星期），这个有 ${expression.split(/\s+/).length} 段`,
      `A cron expression has five fields (minute hour day month weekday); this one has ${expression.split(/\s+/).length}`,
    );
    missing.push(t('改正 cron 表达式', 'fix the cron expression'));
    ok = false;
  }
  let endsAt: string | undefined;
  if (values.endsAt.trim() !== '' && timezone !== '' && errors.timezone === undefined) {
    const instant = zonedWallTimeToInstant(values.endsAt, timezone);
    if (instant === null) {
      errors.endsAt = t('读不出这个时间', 'This time cannot be read');
      missing.push(t('改正结束时间', 'fix the end time'));
      ok = false;
    } else {
      endsAt = instant;
    }
  }
  return ok
    ? { kind: 'cron', expression, timezone, ...(endsAt !== undefined ? { endsAt } : {}) }
    : null;
}

/**
 * The form read: the definition it makes, or what is wrong. `procedureRequired` is `false` when
 * editing a scheduled task whose action the form does not change (a 「一段话」 one, TR3b).
 */
export function readTriggerForm(
  values: TriggerFormValues,
  t: Translate,
  options: { readonly procedureRequired?: boolean } = {},
): TriggerFormRead {
  const errors: Partial<Record<TriggerFormField, string>> = {};
  const missing: string[] = [];

  const name = values.name.trim();
  if (name === '') {
    errors.name = t('填写名字', 'Enter a name');
    missing.push(t('填写名字', 'enter a name'));
  } else if (name.length > TRIGGER_NAME_MAX_CHARS) {
    errors.name = t(
      `最多 ${TRIGGER_NAME_MAX_CHARS} 个字符`,
      `At most ${TRIGGER_NAME_MAX_CHARS} characters`,
    );
    missing.push(t('缩短名字', 'shorten the name'));
  }

  const procedureRequired = options.procedureRequired ?? true;
  if (procedureRequired && values.procedureId === '') {
    errors.procedure = t('选择一个已发布的流程', 'Choose a published Procedure');
    missing.push(t('选择流程', 'choose a Procedure'));
  }
  const parameters = parsedParameters(values.parameters);
  if (parameters === null) {
    errors.parameters = t(
      '参数要写成一个 JSON 对象，比如 {"region": "cn"}；不需要参数就留空',
      'Write the parameters as one JSON object, like {"region": "cn"}; leave it empty for none',
    );
    missing.push(t('改正参数', 'fix the parameters'));
  }

  const schedule = readSchedule(values, t, errors, missing);

  const maxTokens = wholeNumber(values.maxTokens, 1);
  const maxSteps = wholeNumber(values.maxSteps, 1);
  const maxRevisions = wholeNumber(values.maxRevisions, 0);
  const minutes = Number(values.maxWallClockMinutes.trim());
  const maxWallClockSeconds =
    values.maxWallClockMinutes.trim() !== '' && Number.isFinite(minutes) && minutes > 0
      ? Math.max(1, Math.round(minutes * 60))
      : null;
  if (
    maxTokens === null ||
    maxSteps === null ||
    maxRevisions === null ||
    maxWallClockSeconds === null
  ) {
    errors.budget = t(
      'Token 与步骤尝试是 1 以上的整数，计划修订是 0 以上的整数，用时是大于 0 的分钟数',
      'Tokens and step attempts are whole numbers from 1, plan revisions from 0, and the wall clock is minutes above 0',
    );
    missing.push(t('改正每次运行的预算', 'fix the budget of each run'));
  }

  const pauseAfterFailures = wholeNumber(
    values.pauseAfterFailures,
    1,
    TRIGGER_PAUSE_AFTER_FAILURES_MAX,
  );
  if (pauseAfterFailures === null) {
    errors.pauseAfterFailures = t(
      `1–${TRIGGER_PAUSE_AFTER_FAILURES_MAX} 的整数`,
      `A whole number 1–${TRIGGER_PAUSE_AFTER_FAILURES_MAX}`,
    );
    missing.push(t('改正连续失败次数', 'fix the failures in a row'));
  }

  const complete = Object.keys(errors).length === 0 && schedule !== null;
  const budget: GoalBudget | null =
    maxTokens !== null && maxSteps !== null && maxRevisions !== null && maxWallClockSeconds !== null
      ? { maxTokens, maxSteps, maxRevisions, maxWallClockSeconds }
      : null;
  const action: TriggerActionParams = {
    kind: 'procedure',
    procedureId: values.procedureId,
    ...(parameters ? { parameters } : {}),
  };
  return {
    errors,
    missing,
    schedule,
    definition:
      complete && budget !== null && pauseAfterFailures !== null
        ? {
            name,
            schedule,
            action,
            readOnly: values.readOnly,
            budget,
            pauseAfterFailures,
          }
        : null,
  };
}

// -------------------------------------------------------------------------------------------
// What a change sends
// -------------------------------------------------------------------------------------------

/** JSON with its keys in order, so two values that mean the same compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameInstant(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return Date.parse(a) === Date.parse(b);
}

export function sameSchedule(a: TriggerSchedule, b: TriggerSchedule): boolean {
  if (a.kind === 'once' && b.kind === 'once') {
    return a.timezone === b.timezone && sameInstant(a.at, b.at);
  }
  if (a.kind === 'cron' && b.kind === 'cron') {
    return (
      a.timezone === b.timezone &&
      a.expression.trim().split(/\s+/).join(' ') === b.expression.trim().split(/\s+/).join(' ') &&
      sameInstant(a.endsAt, b.endsAt)
    );
  }
  return false;
}

/** `update_trigger`'s change fields (each given whole, I-T4), without `triggerId` and `revision`. */
export type TriggerChange = Partial<
  Pick<
    TriggerDefinitionParams,
    'name' | 'schedule' | 'action' | 'readOnly' | 'budget' | 'pauseAfterFailures'
  >
>;

/**
 * The fields of `definition` that differ from the revision in force — only those are sent, each
 * whole. The action: the same Procedure keeps the version the scheduled task pinned (the change
 * names it) unless `moveToLatest`; another Procedure takes its latest published version. A
 * 「一段话」 action (TR3b) is not changed here.
 */
export function triggerChange(
  trigger: TriggerWire,
  definition: TriggerDefinitionParams,
  moveToLatest: boolean,
): TriggerChange {
  const change: {
    -readonly [K in keyof TriggerChange]: TriggerChange[K];
  } = {};
  if (definition.name !== trigger.name) change.name = definition.name;
  if (!sameSchedule(definition.schedule, trigger.schedule)) change.schedule = definition.schedule;
  const current = trigger.action;
  const wanted = definition.action;
  if (current.kind === 'procedure' && wanted.kind === 'procedure') {
    const sameProcedure = wanted.procedureId === current.procedureId;
    const sameParameters =
      canonical(wanted.parameters ?? null) === canonical(current.parameters ?? null);
    if (!sameProcedure || !sameParameters || moveToLatest) {
      change.action = {
        kind: 'procedure',
        procedureId: wanted.procedureId,
        ...(sameProcedure && !moveToLatest ? { version: current.version } : {}),
        ...(wanted.parameters !== undefined ? { parameters: wanted.parameters } : {}),
      };
    }
  }
  if (definition.readOnly !== undefined && definition.readOnly !== trigger.readOnly) {
    change.readOnly = definition.readOnly;
  }
  if (
    definition.budget !== undefined &&
    canonical(definition.budget) !== canonical(trigger.budget)
  ) {
    change.budget = definition.budget;
  }
  if (
    definition.pauseAfterFailures !== undefined &&
    definition.pauseAfterFailures !== trigger.pauseAfterFailures
  ) {
    change.pauseAfterFailures = definition.pauseAfterFailures;
  }
  return change;
}

/** Where one of the kernel's problems (`details.problems`, `<path>: <why>`) belongs on the form;
 *  `null` for one no field holds (it is listed above 保存). */
export function fieldOfTriggerProblem(problem: string): TriggerFormField | null {
  const path = /^([^:]+):/.exec(problem)?.[1]?.trim() ?? '';
  const head = path.split('.')[0];
  if (head === 'schedule') {
    if (path === 'schedule.expression') return 'expression';
    if (path === 'schedule.timezone') return 'timezone';
    if (path === 'schedule.endsAt') return 'endsAt';
    if (path === 'schedule.at') return 'at';
    return 'schedule';
  }
  if (head === 'action') {
    return path.startsWith('action.parameters') ? 'parameters' : 'procedure';
  }
  if (
    head === 'name' ||
    head === 'budget' ||
    head === 'pauseAfterFailures' ||
    head === 'readOnly'
  ) {
    return head;
  }
  return null;
}

/** Why a Procedure choice cannot run on a schedule, after its name in the list (#1718 UX P2). */
export function procedureNoPlanLabel(
  reason: NonNullable<ProcedureChoice['noPlan']>,
  t: Translate,
): string {
  return reason === 'manual_step'
    ? t(
        '有门操作或审批步骤，不能定时运行',
        'has an Operation or approval step: cannot run on a schedule',
      )
    : t('没有 Worker 步骤，不能定时运行', 'no Worker step: cannot run on a schedule');
}

/** One of the kernel's problems no field holds, as the person reads it: `raw` is the kernel's
 *  own text, for 「技术细节」, when the sentence leaves out what it names (an id). */
export interface TriggerFormProblem {
  readonly text: string;
  readonly raw: string | null;
}

/**
 * #1718 UX P2: a problem `create_trigger` / `update_trigger` refused for that no field of the form
 * holds — they come from making a goal of the Procedure (`goal/from-procedure.ts`, the plan's own
 * checks) — in the person's words: the ones the kernel words the same way each time, and for any
 * other a sentence that it cannot make a goal now, the kernel's text under 「技术细节」.
 */
export function triggerFormProblem(problem: string, t: Translate): TriggerFormProblem {
  const manual = /^Procedure step (\d+) is an? (operation|approval) step — /.exec(problem);
  if (manual) {
    const [, n, kind] = manual;
    return {
      text:
        kind === 'operation'
          ? t(
              `这个流程的第 ${n} 步是门操作步骤：这种流程只能由人照着做，建不成目标，不能定时运行`,
              `Step ${n} of this Procedure is an Operation step: such a Procedure is followed by hand and makes no goal, so it cannot run on a schedule`,
            )
          : t(
              `这个流程的第 ${n} 步是审批步骤：这种流程只能由人照着做，建不成目标，不能定时运行`,
              `Step ${n} of this Procedure is an approval step: such a Procedure is followed by hand and makes no goal, so it cannot run on a schedule`,
            ),
      raw: null,
    };
  }
  if (problem === "the Procedure has no worker step — a goal's plan runs at least one Worker") {
    return {
      text: t(
        '这个流程没有 Worker 步骤：目标的计划至少要运行一个 Worker，所以它不能定时运行',
        'This Procedure has no Worker step: a goal’s plan runs at least one Worker, so it cannot run on a schedule',
      ),
      raw: null,
    };
  }
  const missing = /^step "([^"]+)": WorkerDefinition \S+ does not exist$/.exec(problem);
  if (missing) {
    return {
      text: t(
        `流程的步骤 ${missing[1]} 要运行的 Worker 版本在这个工作区里没有：换一个流程，或先在「能力目录」里把那个 Worker 发布出来`,
        `The Worker version step ${missing[1]} of the Procedure runs is not in this workspace: choose another Procedure, or publish that Worker in the Catalog first`,
      ),
      raw: problem,
    };
  }
  return {
    text: t('这个流程现在建不成目标', 'This Procedure cannot make a goal now'),
    raw: problem,
  };
}
