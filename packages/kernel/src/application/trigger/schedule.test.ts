import type { TriggerSchedule } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { checkSchedule, isTimezone, nextRunTimes, parseCron } from './schedule.js';

/** `instants` as the wall clock in `timezone` reads them: `2026-03-08 03:00`. */
function local(instants: readonly Date[], timezone: string): string[] {
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  return instants.map((instant) => format.format(instant));
}

const iso = (instants: readonly Date[]): string[] => instants.map((i) => i.toISOString());

const cron = (expression: string, timezone: string, endsAt?: string): TriggerSchedule => ({
  kind: 'cron',
  expression,
  timezone,
  ...(endsAt !== undefined ? { endsAt } : {}),
});

describe('parseCron', () => {
  it('reads values, ranges, steps, lists and names in each of the five fields', () => {
    const spec = parseCron('0,30 9-17/4 1,15 JAN-mar */2');
    if (typeof spec === 'string') throw new Error(spec);
    expect(spec.minutes).toEqual([0, 30]);
    expect(spec.hours).toEqual([9, 13, 17]);
    expect([...spec.daysOfMonth]).toEqual([1, 15]);
    expect([...spec.months]).toEqual([1, 2, 3]);
    expect([...spec.daysOfWeek].sort()).toEqual([0, 2, 4, 6]);
    expect(spec.dayOfMonthRestricted).toBe(true);
    expect(spec.dayOfWeekRestricted).toBe(false);
  });

  it('reads 7 as Sunday, and a/n as from a to the end of the field', () => {
    const spec = parseCron('5/20 * * * 5-7');
    if (typeof spec === 'string') throw new Error(spec);
    expect(spec.minutes).toEqual([5, 25, 45]);
    expect([...spec.daysOfWeek].sort()).toEqual([0, 5, 6]);
  });

  it.each([
    ['0 9 * *', /five fields/],
    ['0 9 * * * *', /five fields/],
    ['60 9 * * *', /minute field "60"/],
    ['0 24 * * *', /hour field "24"/],
    ['0 9 0 * *', /day of month field "0"/],
    ['0 9 * 13 *', /month field "13"/],
    ['0 9 * * 8', /day of week field "8"/],
    ['0 17-9 * * *', /runs backwards/],
    ['*/0 * * * *', /step must be a whole number/],
    ['1-2-3 * * * *', /not a value, range or step/],
    ['0 9 * * MONDAY', /MONDAY is not a day of week/],
    ['0 9 , * *', /not a value, range or step/],
  ])('refuses %s', (expression, message) => {
    expect(parseCron(expression)).toMatch(message);
  });
});

describe('isTimezone', () => {
  it('takes IANA names, in any case', () => {
    for (const name of [
      'Asia/Shanghai',
      'asia/shanghai',
      'UTC',
      'America/Argentina/Buenos_Aires',
    ]) {
      expect(isTimezone(name)).toBe(true);
    }
  });

  it('refuses an offset, an unknown place and an empty name', () => {
    for (const name of ['+08:00', 'Mars/Olympus_Mons', '', 'Asia']) {
      expect(isTimezone(name)).toBe(false);
    }
  });
});

describe('nextRunTimes', () => {
  it('counts wall-clock times in the schedule’s zone, strictly after the instant given', () => {
    const times = nextRunTimes(
      cron('0 9 * * 1', 'Asia/Shanghai'),
      new Date('2026-12-07T01:00:00Z'), // Monday 09:00 in Shanghai: not after itself
      3,
    );
    expect(local(times, 'Asia/Shanghai')).toEqual([
      '2026-12-14 09:00',
      '2026-12-21 09:00',
      '2026-12-28 09:00',
    ]);
  });

  it('runs a time a spring-forward night skips at the time the clock jumps to', () => {
    // America/Los_Angeles, 2026-03-08: 02:00 PST becomes 03:00 PDT.
    const times = nextRunTimes(
      cron('30 2 * * *', 'America/Los_Angeles'),
      new Date('2026-03-07T00:00:00Z'),
      3,
    );
    expect(iso(times)).toEqual([
      '2026-03-07T10:30:00.000Z', // 02:30 PST
      '2026-03-08T10:00:00.000Z', // 02:30 does not exist: 03:00 PDT
      '2026-03-09T09:30:00.000Z', // 02:30 PDT
    ]);
  });

  it('counts once the times a skipped hour moves onto one instant', () => {
    const times = nextRunTimes(
      cron('0,30 2,3 * * *', 'America/Los_Angeles'),
      new Date('2026-03-08T08:00:00Z'), // 00:00 PST
      3,
    );
    // 02:00, 02:30 and 03:00 all run at 03:00 PDT, once; then 03:30.
    expect(local(times, 'America/Los_Angeles')).toEqual([
      '2026-03-08 03:00',
      '2026-03-08 03:30',
      '2026-03-09 02:00',
    ]);
  });

  it('runs a time a fall-back night repeats once, at its first occurrence', () => {
    // America/Los_Angeles, 2026-11-01: 02:00 PDT becomes 01:00 PST; 01:30 happens twice.
    const times = nextRunTimes(
      cron('30 1 * * *', 'America/Los_Angeles'),
      new Date('2026-11-01T07:00:00Z'),
      2,
    );
    expect(iso(times)).toEqual([
      '2026-11-01T08:30:00.000Z', // 01:30 PDT, not 09:30Z (01:30 PST)
      '2026-11-02T09:30:00.000Z',
    ]);
  });

  it('does not run the repeated hour again from inside its second pass', () => {
    const times = nextRunTimes(
      cron('*/15 * * * *', 'America/Los_Angeles'),
      new Date('2026-11-01T09:10:00Z'), // 01:10 PST, the second 01:10
      2,
    );
    expect(iso(times)).toEqual(['2026-11-01T10:00:00.000Z', '2026-11-01T10:15:00.000Z']);
  });

  it('moves a skipped time in a half-hour daylight-saving zone to the jump too', () => {
    // Australia/Lord_Howe, 2026-10-04: 02:00 becomes 02:30.
    const times = nextRunTimes(
      cron('15 2 * * *', 'Australia/Lord_Howe'),
      new Date('2026-10-02T00:00:00Z'),
      2,
    );
    expect(local(times, 'Australia/Lord_Howe')).toEqual(['2026-10-03 02:15', '2026-10-04 02:30']);
  });

  it('matches a day by either day field when both are restricted (Vixie cron)', () => {
    const times = nextRunTimes(cron('0 0 13 * 5', 'UTC'), new Date('2026-02-01T00:00:00Z'), 4);
    expect(iso(times)).toEqual([
      '2026-02-06T00:00:00.000Z', // Friday
      '2026-02-13T00:00:00.000Z', // the 13th, and a Friday
      '2026-02-20T00:00:00.000Z',
      '2026-02-27T00:00:00.000Z',
    ]);
  });

  it('stops at endsAt, and gives a once schedule its one time while it is ahead', () => {
    const daily = cron('0 12 * * *', 'UTC', '2026-12-03T12:00:00Z');
    expect(iso(nextRunTimes(daily, new Date('2026-12-01T00:00:00Z'), 5))).toEqual([
      '2026-12-01T12:00:00.000Z',
      '2026-12-02T12:00:00.000Z',
      '2026-12-03T12:00:00.000Z',
    ]);
    const once: TriggerSchedule = {
      kind: 'once',
      at: '2026-12-24T09:00:00+08:00',
      timezone: 'UTC',
    };
    expect(iso(nextRunTimes(once, new Date('2026-12-01T00:00:00Z'), 5))).toEqual([
      '2026-12-24T01:00:00.000Z',
    ]);
    expect(nextRunTimes(once, new Date('2026-12-25T00:00:00Z'), 5)).toEqual([]);
  });

  it('finds 29 February years ahead', () => {
    const times = nextRunTimes(cron('0 0 29 2 *', 'UTC'), new Date('2026-12-01T00:00:00Z'), 2);
    expect(iso(times)).toEqual(['2028-02-29T00:00:00.000Z', '2032-02-29T00:00:00.000Z']);
  });
});

describe('checkSchedule', () => {
  const now = new Date('2026-12-04T00:00:00Z');

  it('takes a readable schedule that fires no more often than the shortest interval', () => {
    expect(checkSchedule(cron('*/15 * * * *', 'Asia/Shanghai'), now, 15)).toEqual([]);
    expect(checkSchedule(cron('30 2 * * *', 'America/Los_Angeles'), now, 15)).toEqual([]);
    expect(
      checkSchedule({ kind: 'once', at: '2026-12-05T09:00:00+08:00', timezone: 'UTC' }, now, 15),
    ).toEqual([]);
  });

  it('refuses what it cannot read, with where and why', () => {
    expect(checkSchedule(cron('0 25 * * *', '+08:00'), now, 15)).toEqual([
      {
        code: 'invalid_timezone',
        path: ['schedule', 'timezone'],
        message: expect.stringMatching(/IANA/),
      },
      {
        code: 'invalid_cron',
        path: ['schedule', 'expression'],
        message: expect.stringMatching(/hour field "25"/),
      },
    ]);
  });

  it('refuses a time or an end that has passed', () => {
    expect(
      checkSchedule({ kind: 'once', at: '2026-12-03T00:00:00Z', timezone: 'UTC' }, now, 15),
    ).toEqual([{ code: 'in_past', path: ['schedule', 'at'], message: 'this time has passed' }]);
    expect(checkSchedule(cron('0 9 * * *', 'UTC', '2026-12-01T00:00:00Z'), now, 15)).toEqual([
      { code: 'in_past', path: ['schedule', 'endsAt'], message: 'this time has passed' },
    ]);
  });

  it('refuses an expression that matches no date, or nothing before its end', () => {
    expect(checkSchedule(cron('0 0 30 2 *', 'UTC'), now, 15)).toEqual([
      {
        code: 'never_fires',
        path: ['schedule', 'expression'],
        message: expect.stringMatching(/no date/),
      },
    ]);
    expect(checkSchedule(cron('0 0 1 1 *', 'UTC', '2026-12-20T00:00:00Z'), now, 15)).toEqual([
      {
        code: 'never_fires',
        path: ['schedule', 'expression'],
        message: expect.stringMatching(/before endsAt/),
      },
    ]);
  });

  it('refuses a schedule with any two times closer than the shortest interval', () => {
    expect(checkSchedule(cron('*/5 * * * *', 'UTC'), now, 15)).toEqual([
      {
        code: 'too_frequent',
        path: ['schedule', 'expression'],
        message:
          'two of its times are 5 minutes apart; the shortest interval allowed is 15 minutes',
      },
    ]);
    // Once a day, but two times ten minutes apart.
    expect(checkSchedule(cron('0,10 9 * * *', 'UTC'), now, 15)[0]?.code).toBe('too_frequent');
    // Only on 29 February, years ahead.
    expect(checkSchedule(cron('0,5 9 29 2 *', 'UTC'), now, 15)[0]?.code).toBe('too_frequent');
  });

  it('sees an interval only a spring-forward night shortens', () => {
    // 01:45 and 03:05 are 80 minutes apart every day but 2027-03-14, when 01:45 PST to 03:05 PDT
    // is 20 minutes.
    const schedule = cron('5,45 1,3 * * *', 'America/Los_Angeles');
    expect(checkSchedule(schedule, now, 20)).toEqual([]);
    expect(checkSchedule(schedule, now, 30)[0]).toMatchObject({
      code: 'too_frequent',
      message: expect.stringMatching(/20 minutes apart/),
    });
  });

  it('answers a frequent schedule quickly', () => {
    const started = performance.now();
    expect(checkSchedule(cron('*/15 * * * *', 'Europe/Berlin'), now, 15)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
