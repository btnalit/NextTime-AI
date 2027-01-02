import {
  type GoalBudget,
  type ProcedureStep,
  type ProcedureSummaryWire,
  TRIGGER_CRON_EXPRESSION_MAX_CHARS,
  TRIGGER_NAME_MAX_CHARS,
  TRIGGER_PAUSE_AFTER_FAILURES_DEFAULT,
  TRIGGER_PAUSE_AFTER_FAILURES_MAX,
  TRIGGER_PROMPT_MAX_CHARS,
  TRIGGER_TIMEZONE_MAX_CHARS,
  type TriggerActionParams,
  type TriggerDefinitionParams,
  type TriggerSchedule,
  type TriggerWire,
  isOutputJsonValue,
} from '@nexttime/shared';
import { holdOnlyProblemText } from './check-baselines.js';
import type { Translate } from './i18n.js';
import {
  type ProcedureNoPlan,
  noPlanProblem,
  parsedProcedureParameters,
  parsedProcedureSteps,
  procedureActions,
  procedureNoPlanReason,
  procedureNoPlanText,
  procedurePlanPlaces,
} from './procedure-template.js';
import { instantToZonedWallTime, zonedWallTimeToInstant } from './triggers.js';

/**
 * lib/trigger-form (S11 TR2b, C-006): the scheduled task form's values, what they make
 * (`create_trigger`'s definition, `update_trigger`'s change) and what is wrong with them before the
 * kernel is asked. The kernel still decides every rule that needs it — a cron expression it cannot
 * read, the shortest interval, the Procedure's parameters, the plan they make
 * (`preview_trigger_schedule` says the schedule's first, the write the rest, `details.problems`);
 * this file only refuses what is plainly incomplete, so 保存 can say what is still needed.
 *
 * TR3b: what it does is a published Procedure (builder or above) or 「一段话」, a sentence the
 * workspace's read-only Worker is handed each time (any member). A sentence's run is always
 * read-only and its budget is the platform's (`preview_trigger_schedule`'s `promptBudget`) unless
 * the person lowers it — never above it, field by field.
 */

/** A field of the form, as a refusal or a problem lands on it. */
export type TriggerFormField =
  | 'name'
  | 'procedure'
  | 'parameters'
  | 'prompt'
  | 'schedule'
  | 'expression'
  | 'timezone'
  | 'endsAt'
  | 'at'
  | 'readOnly'
  | 'budget'
  | 'pauseAfterFailures';

export type TriggerScheduleKind = TriggerSchedule['kind'];

/** What it does: run a published Procedure, or hand a sentence to the read-only Worker. */
export type TriggerActionKind = TriggerActionParams['kind'];

/** What the form holds, as typed. Times are wall-clock times in `timezone` (`datetime-local`). */
export interface TriggerFormValues {
  readonly name: string;
  readonly actionKind: TriggerActionKind;
  readonly procedureId: string;
  /** The parameters as JSON text; empty for none. */
  readonly parameters: string;
  /** prompt: the sentence handed to the read-only Worker each time. */
  readonly promptText: string;
  /** prompt: each run takes the platform's budget, so the four fields below are not sent. */
  readonly promptBudgetDefault: boolean;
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
 *  (as the kernel's default), and a modest budget per run — a sentence takes the platform's. */
export function newTriggerForm(
  timezone: string,
  actionKind: TriggerActionKind = 'procedure',
): TriggerFormValues {
  return {
    name: '',
    actionKind,
    procedureId: '',
    parameters: '',
    promptText: '',
    promptBudgetDefault: true,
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
    actionKind: action.kind,
    procedureId: action.kind === 'procedure' ? action.procedureId : '',
    parameters:
      action.kind === 'procedure' && action.parameters !== null
        ? JSON.stringify(action.parameters, null, 2)
        : '',
    promptText: action.kind === 'prompt' ? action.text : '',
    // A sentence's budget as it holds it now, to lower or keep; one made from a Procedure's takes
    // the platform's unless the person names another.
    promptBudgetDefault: action.kind !== 'prompt',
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
  readonly noPlan: ProcedureNoPlan | null;
  /** Its steps, `null` one that does not parse; none when they are not known. */
  readonly steps: readonly (ProcedureStep | null)[];
  /** The plan step key each step of the plan has (its own `key`, else `step-<n>`) → its 1-based place
   *  among the Procedure's steps, so a refusal about a plan step names the step a person sees. */
  readonly stepNumbers: ReadonlyMap<string, number>;
}

/** Each plan step's key → its 1-based place among the Procedure's steps. */
function stepNumbersOf(steps: readonly (ProcedureStep | null)[]): ReadonlyMap<string, number> {
  const numbers = new Map<string, number>();
  for (const [index, place] of procedurePlanPlaces(steps)) {
    numbers.set(place.key, index + 1);
  }
  return numbers;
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
    const steps = parsedProcedureSteps(published.steps);
    byId.set(published.id, {
      id: published.id,
      name: published.name,
      version: published.version,
      parameters: published.parameters,
      noPlan: procedureNoPlanReason(steps, published.operations),
      steps,
      stepNumbers: stepNumbersOf(steps),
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

/** The budget fields as the form labels them, for a sentence naming which are over the ceiling. */
const BUDGET_FIELD_LABELS: Readonly<Record<keyof GoalBudget, readonly [string, string]>> = {
  maxTokens: ['Token', 'tokens'],
  maxSteps: ['步骤尝试', 'step attempts'],
  maxRevisions: ['计划修订', 'plan revisions'],
  maxWallClockSeconds: ['用时', 'wall clock'],
};

/** One budget value as the form shows it (the wall clock in minutes). */
function budgetValueText(field: keyof GoalBudget, value: number, t: Translate): string {
  if (field !== 'maxWallClockSeconds') return String(value);
  const minutes = Number((value / 60).toFixed(2));
  return t(`${minutes} 分钟`, `${minutes} minutes`);
}

/** One field's most: 「Token 最多 200000」「用时最多 30 分钟」 (a space only beside Latin). */
function budgetAtMost(field: keyof GoalBudget, value: number, t: Translate): string {
  const [zh, en] = BUDGET_FIELD_LABELS[field];
  const text = budgetValueText(field, value, t);
  return t(`${zh}${/[A-Za-z]$/.test(zh) ? ' ' : ''}最多 ${text}`, `at most ${text} ${en}`);
}

/** A budget in a line, the way the form's four fields name it: 「Token 200000、步骤尝试 3、…」. */
export function budgetText(budget: GoalBudget, t: Translate): string {
  return (Object.keys(BUDGET_FIELD_LABELS) as (keyof GoalBudget)[])
    .map((field) => {
      const [zh, en] = BUDGET_FIELD_LABELS[field];
      return t(
        `${zh} ${budgetValueText(field, budget[field], t)}`,
        `${budgetValueText(field, budget[field], t)} ${en}`,
      );
    })
    .join(t('、', ', '));
}

/** The four budget fields as the form holds them (the wall clock in minutes). */
export function budgetFormValues(
  budget: GoalBudget,
): Pick<TriggerFormValues, 'maxTokens' | 'maxSteps' | 'maxRevisions' | 'maxWallClockMinutes'> {
  return {
    maxTokens: String(budget.maxTokens),
    maxSteps: String(budget.maxSteps),
    maxRevisions: String(budget.maxRevisions),
    maxWallClockMinutes: String(Number((budget.maxWallClockSeconds / 60).toFixed(2))),
  };
}

/**
 * Whether a sentence's form, as first shown, holds the platform's budget as it is now: the budget
 * the scheduled task holds, untouched, equal to the platform's field by field. One made with the
 * platform's budget holds the platform's values of that day (the kernel copies them), so without
 * this its form would show them as the person's own (#1724 UX). Asked once, when the platform's
 * budget is first read: after that an equal budget is one the person chose.
 */
export function holdsPlatformBudget(
  values: TriggerFormValues,
  held: GoalBudget,
  platform: GoalBudget,
): boolean {
  if (values.actionKind !== 'prompt' || values.promptBudgetDefault) return false;
  const shown = budgetFormValues(held);
  const platformShown = budgetFormValues(platform);
  return (Object.keys(shown) as (keyof typeof shown)[]).every(
    (key) => values[key] === shown[key] && shown[key] === platformShown[key],
  );
}

/** The fields of `budget` above `ceiling` (the platform's for a sentence), in the form's order. */
export function budgetAboveCeiling(
  budget: GoalBudget,
  ceiling: GoalBudget,
): readonly (keyof GoalBudget)[] {
  return (Object.keys(BUDGET_FIELD_LABELS) as (keyof GoalBudget)[]).filter(
    (field) => budget[field] > ceiling[field],
  );
}

export interface ReadTriggerFormOptions {
  /** The platform's budget for a sentence — its default and ceiling — once the kernel said it
   *  (`preview_trigger_schedule`'s `promptBudget`); `null` while it is not known. */
  readonly promptCeiling?: GoalBudget | null;
  /** A change, not a new one. A change that names no budget keeps the stored one, so a sentence
   *  that takes the platform's budget names it there (`promptCeiling`, once known). */
  readonly editing?: boolean;
}

/** The form read: the definition it makes, or what is wrong. */
export function readTriggerForm(
  values: TriggerFormValues,
  t: Translate,
  options: ReadTriggerFormOptions = {},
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

  const prompt = values.actionKind === 'prompt';
  let action: TriggerActionParams | null = null;
  if (prompt) {
    const text = values.promptText;
    if (!/\S/.test(text)) {
      errors.prompt = t('写下每次要它做的事', 'Write what it is to do each time');
      missing.push(t('写这段话', 'write the sentence'));
    } else if (text.length > TRIGGER_PROMPT_MAX_CHARS) {
      errors.prompt = t(
        `最多 ${TRIGGER_PROMPT_MAX_CHARS} 个字符，现在 ${text.length} 个`,
        `At most ${TRIGGER_PROMPT_MAX_CHARS} characters; this is ${text.length}`,
      );
      missing.push(t('缩短这段话', 'shorten the sentence'));
    } else {
      action = { kind: 'prompt', text };
    }
  } else {
    if (values.procedureId === '') {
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
    } else if (values.procedureId !== '') {
      action = {
        kind: 'procedure',
        procedureId: values.procedureId,
        ...(parameters ? { parameters } : {}),
      };
    }
  }

  const schedule = readSchedule(values, t, errors, missing);

  // A sentence that takes the platform's budget: a new one names none (the kernel gives it the
  // platform's); a change names the platform's, since one that names none keeps the stored budget.
  const platformBudget = prompt && values.promptBudgetDefault;
  const platformNamed = platformBudget && options.editing === true;
  const platformUnknown = platformNamed && !options.promptCeiling;
  if (platformUnknown) {
    missing.push(t('等平台的预算读出来', 'wait for the platform’s budget'));
  }
  const maxTokens = wholeNumber(values.maxTokens, 1);
  const maxSteps = wholeNumber(values.maxSteps, 1);
  const maxRevisions = wholeNumber(values.maxRevisions, 0);
  const minutes = Number(values.maxWallClockMinutes.trim());
  const maxWallClockSeconds =
    values.maxWallClockMinutes.trim() !== '' && Number.isFinite(minutes) && minutes > 0
      ? Math.max(1, Math.round(minutes * 60))
      : null;
  const budget: GoalBudget | null =
    maxTokens !== null && maxSteps !== null && maxRevisions !== null && maxWallClockSeconds !== null
      ? { maxTokens, maxSteps, maxRevisions, maxWallClockSeconds }
      : null;
  if (!platformBudget && budget === null) {
    errors.budget = t(
      'Token 与步骤尝试是 1 以上的整数，计划修订是 0 以上的整数，用时是大于 0 的分钟数',
      'Tokens and step attempts are whole numbers from 1, plan revisions from 0, and the wall clock is minutes above 0',
    );
    missing.push(t('改正每次运行的预算', 'fix the budget of each run'));
  } else if (!platformBudget && prompt && budget !== null && options.promptCeiling) {
    const ceiling = options.promptCeiling;
    const over = budgetAboveCeiling(budget, ceiling);
    if (over.length > 0) {
      const most = over.map((field) => budgetAtMost(field, ceiling[field], t));
      errors.budget = t(
        `不能超过平台给「一段话」定的上限：${most.join('、')}`,
        `A sentence’s budget is at most the platform’s: ${most.join(', ')}`,
      );
      missing.push(t('调低每次运行的预算', 'lower the budget of each run'));
    }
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

  return {
    errors,
    missing,
    schedule,
    definition:
      Object.keys(errors).length === 0 &&
      schedule !== null &&
      action !== null &&
      (platformBudget || budget !== null) &&
      !platformUnknown &&
      pauseAfterFailures !== null
        ? {
            name,
            schedule,
            action,
            // A sentence's run is always read-only: the kernel makes it so, and refuses `false`.
            ...(prompt ? {} : { readOnly: values.readOnly }),
            ...(platformNamed && options.promptCeiling
              ? { budget: options.promptCeiling }
              : platformBudget || budget === null
                ? {}
                : { budget }),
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

/** TR3b: a sentence's scheduled task paused because the read-only Worker it pinned no longer
 *  qualifies — resuming keeps that pin and is refused; a change pins the current one. */
export function promptPinGone(
  trigger: Pick<TriggerWire, 'action' | 'status' | 'pauseReason'>,
): boolean {
  return (
    trigger.action.kind === 'prompt' &&
    trigger.status === 'paused' &&
    trigger.pauseReason === 'procedure_unpublished'
  );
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
 * names it) unless `moveToLatest`; another Procedure takes its latest published version; a
 * sentence is sent when its text changed (the kernel keeps the read-only Worker it pinned while
 * that one still qualifies), and always while it is paused because that Worker no longer does —
 * saving it is how it pins the current one ({@link promptPinGone}). A change from a sentence to a
 * Procedure names its budget in the same call (the kernel's rule: the sentence's was the
 * platform's, not one chosen for a Procedure).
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
  } else if (current.kind === 'prompt' && wanted.kind === 'prompt') {
    if (wanted.text !== current.text || promptPinGone(trigger)) {
      change.action = { kind: 'prompt', text: wanted.text };
    }
  } else {
    change.action = wanted;
  }
  if (definition.readOnly !== undefined && definition.readOnly !== trigger.readOnly) {
    change.readOnly = definition.readOnly;
  }
  const toProcedure = current.kind === 'prompt' && wanted.kind === 'procedure';
  if (
    definition.budget !== undefined &&
    (toProcedure || canonical(definition.budget) !== canonical(trigger.budget))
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
    if (path === 'action.text') return 'prompt';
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

/** One `budget…` or `readOnly…` problem the kernel words the same way each time, in the reader's
 *  words; any other as the kernel wrote it. */
export function budgetProblemText(problem: string, t: Translate): string {
  const ceiling =
    /^budget\.(maxTokens|maxSteps|maxRevisions|maxWallClockSeconds): at most (\d+) for a scheduled task that hands a sentence to the read-only Worker/.exec(
      problem,
    );
  if (ceiling) {
    const most = budgetAtMost(ceiling[1] as keyof GoalBudget, Number(ceiling[2]), t);
    return t(
      `${most}：这是平台给「一段话」定的上限`,
      `The platform’s ceiling for a sentence: ${most}`,
    );
  }
  if (problem === 'readOnly: a prompt trigger is always read-only') {
    return t('「一段话」的运行总是只读', 'A sentence’s run is always read-only');
  }
  return problem;
}

/** Why a Procedure choice cannot run on a schedule, after its name in the list (#1718 UX P2). */
export function procedureNoPlanLabel({ reason }: ProcedureNoPlan, t: Translate): string {
  switch (reason) {
    case 'not_recorded':
      return t(
        '要先发布新版本，才能定时运行',
        'needs a new version before it can run on a schedule',
      );
    case 'unreadable':
      return t(
        '要先改正动作再发布新版本，才能定时运行',
        'needs its action corrected and a new version before it can run on a schedule',
      );
    case 'only_looks':
      return t(
        '有只查看的动作步骤，不能定时运行',
        'has an action step that only looks: cannot run on a schedule',
      );
    case 'no_step':
      return t(
        '没有运行 Worker 或执行动作的步骤，不能定时运行',
        'runs no Worker and takes no action: cannot run on a schedule',
      );
  }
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
 * other a sentence that it cannot make a goal now, the kernel's text under 「技术细节」. A plan
 * step is named by its place among the chosen Procedure's steps (`procedure`'s `stepNumbers`,
 * #1720 UX P3), its key only when the Procedure is not known.
 */
export function triggerFormProblem(
  problem: string,
  t: Translate,
  procedure: Pick<ProcedureChoice, 'stepNumbers' | 'steps'> | null = null,
): TriggerFormProblem {
  /** 「这个流程的第 2 步」, or the step's key when the Procedure is not known. */
  const stepNamed = (key: string): string => {
    const n = procedure?.stepNumbers.get(key);
    return n !== undefined
      ? t(`这个流程的第 ${n} 步`, `Step ${n} of this Procedure`)
      : t(`流程的步骤 ${key} `, `The Procedure’s step ${key}`);
  };
  const noPlan = noPlanProblem(problem);
  if (noPlan !== null) return { text: procedureNoPlanText(noPlan, t), raw: null };
  // GO19b: an action of a read-only run, which the form says before it is sent.
  const readOnly = /^step "([^"]+)": a read-only run takes no action — /.exec(problem);
  if (readOnly) {
    return {
      text: t(
        `${stepNamed(readOnly[1] as string)}会执行动作，「每次运行只读」的定时任务不能用它：取消勾选，或者换一个流程`,
        `${stepNamed(readOnly[1] as string)} takes an action, so a scheduled task whose runs only read cannot use it: untick “Each run only reads”, or choose another Procedure`,
      ),
      raw: null,
    };
  }
  // GO19b (I-G13): the action was published in another definition after the Procedure was.
  const replaced =
    /^step "([^"]+)": operation: .* is no longer published in the definition this version of the Procedure was published with — /s.exec(
      problem,
    );
  if (replaced) {
    return {
      text: t(
        `${stepNamed(replaced[1] as string)}的动作在这个流程发布之后换过定义：先发布这个流程的新版本，再选它`,
        `The definition of the action of ${inSentence(stepNamed(replaced[1] as string))} was replaced after this Procedure was published: publish a new version of the Procedure first, then choose it`,
      ),
      raw: problem,
    };
  }
  // RS2 (I-BL3): a plan that acts, all of whose checks say they hold already.
  const holdOnly = holdOnlyProblemText(problem, t, procedure?.stepNumbers);
  if (holdOnly !== null) {
    // A read-only run takes no action, so ticking it does not help a Procedure that has one.
    const acts = procedure !== null && procedureActions(procedure.steps).length > 0;
    return {
      text: acts
        ? t(
            `这个流程现在不能这样定时运行：${holdOnly}先改流程再选它。`,
            `This Procedure cannot run on a schedule like this: ${holdOnly} Change the Procedure first.`,
          )
        : t(
            `这个流程现在不能这样定时运行：${holdOnly}先改流程再选它，或者勾选「每次运行只读」。`,
            `This Procedure cannot run on a schedule like this: ${holdOnly} Change the Procedure first, or tick “Each run only reads”.`,
          ),
      raw: null,
    };
  }
  const missing = /^step "([^"]+)": WorkerDefinition \S+ does not exist$/.exec(problem);
  if (missing) {
    const step = stepNamed(missing[1] as string);
    return {
      text: t(
        `${step}要运行的 Worker 版本在这个工作区里没有：换一个流程，或先在「能力目录」里把那个 Worker 发布出来`,
        `${step} runs a Worker version this workspace does not have: choose another Procedure, or publish that Worker in the Catalog first`,
      ),
      raw: problem,
    };
  }
  return {
    text: t('这个流程现在建不成目标', 'This Procedure cannot make a goal now'),
    raw: problem,
  };
}

/** 「Step 2 of …」 within a sentence. */
const inSentence = (words: string): string => words.charAt(0).toLowerCase() + words.slice(1);
