import type { TriggerSchedule } from '@nexttime/shared';

/**
 * application/trigger/schedule (C-006 TR2; docs/console-backend-followup-design-2026-12-03.md §5.8
 * "时间"): when a scheduled task (Trigger) fires. The kernel is the only reader of cron expressions
 * and time zones — `preview_trigger_schedule` answers from here, `create_trigger` /
 * `update_trigger` refuse what this refuses, and the scheduler (TR3) fires at the times this
 * computes — so a client never parses a cron expression itself (handoff §6.8 item 7).
 *
 * A cron expression is the classic five fields — minute (0–59), hour (0–23), day of month (1–31),
 * month (1–12 or JAN–DEC), day of week (0–7 or SUN–SAT, 0 and 7 both Sunday) — each `*`, a value,
 * a range `a-b`, a step `*\/n`, `a-b/n` or `a/n`, or a comma list of those. As in Vixie cron, when
 * both day fields are restricted (neither starts with `*`) a day matches if either does.
 *
 * Times are wall-clock times in the schedule's IANA time zone, which is required: a Trigger never
 * runs on the kernel's own zone. Daylight saving, as §5.8 fixes it:
 *   - a wall-clock time a change skips (02:30 on a spring-forward night) runs at the next valid time
 *     — the instant the clock jumps to (03:00) — and counts once with anything else due then;
 *   - a wall-clock time that occurs twice (01:30 on a fall-back night) runs once, at its first
 *     occurrence.
 *
 * Nothing here reads the clock: every function takes the instant it computes from.
 */

/** One reason a schedule is refused, as `details.problems` carries it (400 `invalid_params`). */
export interface ScheduleProblem {
  readonly code: 'invalid_cron' | 'invalid_timezone' | 'in_past' | 'never_fires' | 'too_frequent';
  /** Where, under the params (`['schedule', 'expression']`). */
  readonly path: readonly string[];
  readonly message: string;
}

/** A cron expression read into the values each field allows, ascending. */
export interface CronSpec {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** 0–6, Sunday 0 (a 7 is read as 0). */
  readonly daysOfWeek: ReadonlySet<number>;
  /** Vixie cron's rule: with both day fields restricted, a day matches if either does. */
  readonly dayOfMonthRestricted: boolean;
  readonly dayOfWeekRestricted: boolean;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * How far ahead a cron expression is looked for its next time: nine years covers the rarest a
 * valid expression can be — 29 February on a given weekday aside, which may not come round for
 * longer and is then refused as never firing (`never_fires`), as is 30 February.
 */
const SEARCH_HORIZON_DAYS = 366 * 9;

/** The shortest-interval check looks at the next year of times, up to this many: a schedule firing
 *  more often than that shows its shortest regular interval long before, and a sparser one is seen
 *  whole for a year, daylight-saving nights included. */
const INTERVAL_CHECK_MAX_TIMES = 5000;
const INTERVAL_CHECK_HORIZON_MS = 366 * DAY_MS;

interface FieldRule {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: readonly string[];
}

const FIELDS: readonly FieldRule[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  {
    name: 'month',
    min: 1,
    max: 12,
    names: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
  },
  { name: 'day of week', min: 0, max: 7, names: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] },
];

function fieldValue(text: string, rule: FieldRule): number | null {
  if (/^\d{1,2}$/.test(text)) {
    const value = Number(text);
    return value >= rule.min && value <= rule.max ? value : null;
  }
  const index = rule.names?.indexOf(text.toUpperCase()) ?? -1;
  if (index < 0) return null;
  // Month names are 1-based, day-of-week names 0-based (SUN = 0).
  return rule.min + index;
}

/** One field's allowed values, or why it cannot be read. */
function parseField(text: string, rule: FieldRule): number[] | string {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const [range, stepText, extra] = part.split('/');
    if (range === undefined || range === '' || extra !== undefined) {
      return `${rule.name} field "${part}" is not a value, range or step`;
    }
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,2}$/.test(stepText) || Number(stepText) < 1) {
        return `${rule.name} field "${part}": the step must be a whole number from 1`;
      }
      step = Number(stepText);
    }
    let from: number;
    let to: number;
    if (range === '*') {
      from = rule.min;
      to = rule.max;
    } else {
      const bounds = range.split('-');
      if (bounds.length > 2) return `${rule.name} field "${part}" is not a value, range or step`;
      const low = fieldValue(bounds[0] ?? '', rule);
      if (low === null) {
        return `${rule.name} field "${part}": ${bounds[0]} is not a ${rule.name} (${rule.min}–${rule.max})`;
      }
      from = low;
      if (bounds.length === 2) {
        const high = fieldValue(bounds[1] ?? '', rule);
        if (high === null) {
          return `${rule.name} field "${part}": ${bounds[1]} is not a ${rule.name} (${rule.min}–${rule.max})`;
        }
        if (high < low) return `${rule.name} field "${part}": the range runs backwards`;
        to = high;
      } else {
        // `a/n` runs from a to the end of the field; a bare value is itself.
        to = stepText === undefined ? low : rule.max;
      }
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

/** Reads a five-field cron expression, or returns why it cannot. */
export function parseCron(expression: string): CronSpec | string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return `a cron expression has five fields (minute hour day-of-month month day-of-week), this one has ${fields.length}`;
  }
  const parsed: number[][] = [];
  for (const [index, rule] of FIELDS.entries()) {
    const result = parseField(fields[index] as string, rule);
    if (typeof result === 'string') return result;
    parsed.push(result);
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = parsed as [
    number[],
    number[],
    number[],
    number[],
    number[],
  ];
  return {
    minutes,
    hours,
    daysOfMonth: new Set(daysOfMonth),
    months: new Set(months),
    daysOfWeek: new Set(daysOfWeek.map((day) => day % 7)),
    dayOfMonthRestricted: !(fields[2] as string).startsWith('*'),
    dayOfWeekRestricted: !(fields[4] as string).startsWith('*'),
  };
}

// ---------------------------------------------------------------------------------------------
// Wall-clock time in a zone. A "wall" value is the zone's local date and time written as if it
// were UTC (Date.UTC of its parts): comparable, and steppable by days without any zone rules.
// ---------------------------------------------------------------------------------------------

/** IANA names only: `Asia/Shanghai`, `UTC`, `Etc/GMT+8` — not an offset like `+08:00`, which
 *  `Intl` also takes but which never changes with daylight saving and so is not a place's time. */
const TIMEZONE_NAME = /^(?:UTC|GMT|[A-Za-z][A-Za-z_]*(?:\/[A-Za-z0-9_+-]+)+)$/;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

/** Whether `timezone` names an IANA time zone `Intl` knows. The name is kept as the person wrote
 *  it: `Intl` would answer some with an older alias (`America/Argentina/Buenos_Aires` as
 *  `America/Buenos_Aires`), which is the same zone but not what they chose. */
export function isTimezone(timezone: string): boolean {
  if (!TIMEZONE_NAME.test(timezone)) return false;
  try {
    formatterFor(timezone);
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock minute in `timezone` at instant `ms` (seconds dropped). */
function wallAt(ms: number, timezone: string): number {
  const parts = formatterFor(timezone).formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'));
}

/**
 * The instant a wall-clock minute in `timezone` runs at: its first occurrence when the clock shows
 * it twice; when a daylight-saving change skips it, the instant the clock jumps past it — the next
 * valid time.
 */
export function instantOfWall(wall: number, timezone: string): number {
  // The zone's offsets around this wall time: a change within a day either side is enough to
  // see both sides of any daylight-saving transition.
  const offsets = new Set<number>();
  for (const probe of [wall - DAY_MS, wall, wall + DAY_MS]) {
    offsets.add(wallAt(probe, timezone) - Math.floor(probe / MINUTE_MS) * MINUTE_MS);
  }
  const candidates = [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => wallAt(instant, timezone) === wall)
    .sort((a, b) => a - b);
  if (candidates.length > 0) return candidates[0] as number;
  // Skipped: the first minute whose wall clock is past this one. Between the instants the two
  // offsets give, the wall clock only moves forward (a skip, not a repeat), so halve the range.
  const bounds = [...offsets].map((offset) => wall - offset);
  let low = Math.min(...bounds);
  let high = Math.max(...bounds);
  while (high - low > MINUTE_MS) {
    const middle = low + Math.floor((high - low) / MINUTE_MS / 2) * MINUTE_MS;
    if (wallAt(middle, timezone) > wall) high = middle;
    else low = middle;
  }
  return wallAt(low, timezone) > wall ? low : high;
}

function dayMatches(spec: CronSpec, day: Date): boolean {
  if (!spec.months.has(day.getUTCMonth() + 1)) return false;
  const byMonthDay = spec.daysOfMonth.has(day.getUTCDate());
  const byWeekDay = spec.daysOfWeek.has(day.getUTCDay());
  if (spec.dayOfMonthRestricted && spec.dayOfWeekRestricted) return byMonthDay || byWeekDay;
  if (spec.dayOfMonthRestricted) return byMonthDay;
  if (spec.dayOfWeekRestricted) return byWeekDay;
  return true;
}

/** The wall-clock minutes `spec` matches, ascending, from `fromWall` on, within the horizon. */
function* matchingWalls(spec: CronSpec, fromWall: number): Generator<number> {
  const firstDay = Math.floor(fromWall / DAY_MS) * DAY_MS;
  for (let offset = 0; offset <= SEARCH_HORIZON_DAYS; offset += 1) {
    const dayStart = firstDay + offset * DAY_MS;
    if (!dayMatches(spec, new Date(dayStart))) continue;
    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const wall = dayStart + hour * 3_600_000 + minute * MINUTE_MS;
        if (wall >= fromWall) yield wall;
      }
    }
  }
}

/**
 * The next times `schedule` fires strictly after `after`, ascending, at most `count` — fewer when
 * a `once` schedule or an `endsAt` leaves fewer, or none is found within the horizon. The schedule
 * must already have passed {@link checkSchedule} (an unreadable one yields nothing).
 */
export function nextRunTimes(schedule: TriggerSchedule, after: Date, count: number): Date[] {
  if (count <= 0) return [];
  const afterMs = after.getTime();
  if (schedule.kind === 'once') {
    const at = Date.parse(schedule.at);
    return at > afterMs ? [new Date(at)] : [];
  }
  const spec = parseCron(schedule.expression);
  const { timezone } = schedule;
  if (typeof spec === 'string' || !isTimezone(timezone)) return [];
  const endsAt =
    schedule.endsAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(schedule.endsAt);
  const times: Date[] = [];
  let last = Number.NEGATIVE_INFINITY;
  // From the wall-clock minute of `after`: a wall time before it never runs after it (a repeated
  // hour's second pass is not a run, and a skipped time runs at the jump, which is later).
  for (const wall of matchingWalls(spec, wallAt(afterMs, timezone))) {
    const instant = instantOfWall(wall, timezone);
    if (instant <= afterMs || instant === last) continue;
    if (instant > endsAt) break;
    times.push(new Date(instant));
    last = instant;
    if (times.length >= count) break;
  }
  return times;
}

/**
 * Why `schedule` cannot be a Trigger's at `now`: an expression the kernel cannot read, a time zone
 * that is not an IANA one, a time or an end already past, a schedule that never fires, or one that
 * fires more often than every `minIntervalMinutes`. Empty when it can.
 */
export function checkSchedule(
  schedule: TriggerSchedule,
  now: Date,
  minIntervalMinutes: number,
): ScheduleProblem[] {
  const problems: ScheduleProblem[] = [];
  if (!isTimezone(schedule.timezone)) {
    problems.push({
      code: 'invalid_timezone',
      path: ['schedule', 'timezone'],
      message: 'not an IANA time zone name (like Asia/Shanghai, America/Los_Angeles or UTC)',
    });
  }
  if (schedule.kind === 'once') {
    if (Date.parse(schedule.at) <= now.getTime()) {
      problems.push({ code: 'in_past', path: ['schedule', 'at'], message: 'this time has passed' });
    }
    return problems;
  }
  const spec = parseCron(schedule.expression);
  if (typeof spec === 'string') {
    problems.push({ code: 'invalid_cron', path: ['schedule', 'expression'], message: spec });
  }
  if (schedule.endsAt !== undefined && Date.parse(schedule.endsAt) <= now.getTime()) {
    problems.push({
      code: 'in_past',
      path: ['schedule', 'endsAt'],
      message: 'this time has passed',
    });
  }
  if (problems.length > 0) return problems;

  const horizon = now.getTime() + INTERVAL_CHECK_HORIZON_MS;
  const times = nextRunTimes(schedule, now, INTERVAL_CHECK_MAX_TIMES).filter(
    (time, index) => index < 2 || time.getTime() <= horizon,
  );
  if (times.length === 0) {
    problems.push({
      code: 'never_fires',
      path: ['schedule', 'expression'],
      message:
        schedule.endsAt === undefined
          ? 'this expression matches no date (like 30 February)'
          : 'this expression matches no time before endsAt',
    });
    return problems;
  }
  let shortest = Number.POSITIVE_INFINITY;
  for (let index = 1; index < times.length; index += 1) {
    shortest = Math.min(
      shortest,
      (times[index] as Date).getTime() - (times[index - 1] as Date).getTime(),
    );
  }
  if (shortest < minIntervalMinutes * MINUTE_MS) {
    problems.push({
      code: 'too_frequent',
      path: ['schedule', 'expression'],
      message: `two of its times are ${Math.round(shortest / MINUTE_MS)} minutes apart; the shortest interval allowed is ${minIntervalMinutes} minutes`,
    });
  }
  return problems;
}
