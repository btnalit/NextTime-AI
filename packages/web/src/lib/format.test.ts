import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ACTION_KIND_FULL_MAX,
  ACTION_KIND_INLINE_MAX,
  ZH,
  actionKindLabel,
  actionKindRaw,
  actionKindTagText,
  actionKindTagToastText,
  actionKindToastLabel,
  clipMiddle,
  excerpt,
  formatAuditActor,
  formatDateTime,
  formatDateTimeSecondsRange,
  formatDuration,
  formatRelative,
  formatSeen,
  formatStepsDuration,
  formatTime,
  formatTimeSeconds,
  formatTimeSecondsDated,
  humanizeKind,
  prettyJsonVisible,
  redactSensitive,
  shortId,
  zhJoin,
} from './format.js';
import type { Translate } from './i18n.js';

// Every calendar-day-sensitive assertion below needs a fixed, known zone — pin the whole file to
// UTC so it is deterministic on any host/CI machine regardless of its own local zone, and restore
// whatever was there afterwards. The dedicated "时区" describe block below temporarily overrides
// this for its own two zones.
const ORIGINAL_TZ = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'UTC';
});
// `process.env.TZ = undefined` would coerce to the literal string "undefined" (Node stringifies
// every process.env assignment) — a real, invalid TZ value, not "no TZ set" — so an actual
// `delete` is required below, not the usual `= undefined` replacement.
afterAll(() => {
  // biome-ignore lint/performance/noDelete: see the comment above this block.
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

const NOW = Date.parse('2026-09-03T12:00:00.000Z');

describe('format', () => {
  it('redactSensitive keeps a "__proto__" key as a field instead of swapping the prototype', () => {
    const parsed = JSON.parse('{"__proto__": {"apiKey": "k"}, "ok": 1}') as unknown;
    const out = redactSensitive(parsed) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(JSON.stringify(out)).toBe('{"__proto__":{"apiKey":"[redacted]"},"ok":1}');
  });

  it('shortId keeps 8 characters', () => {
    expect(shortId('0123456789abcdef')).toBe('01234567');
    expect(shortId('abc')).toBe('abc');
  });

  it('formatStepsDuration keeps a decimal only under a second', () => {
    const from = '2026-09-03T12:00:00.000Z';
    expect(formatStepsDuration(from, '2026-09-03T12:00:00.600Z', ZH)).toBe('0.6 秒');
    expect(formatStepsDuration(from, '2026-09-03T12:00:06.000Z', ZH)).toBe('6 秒');
    expect(formatStepsDuration(from, '2026-09-03T12:01:06.000Z', ZH)).toBe('1 分 06 秒');
  });

  it('formatDuration renders s / m s / h m', () => {
    expect(formatDuration('2026-09-03T11:59:48.000Z', null, ZH, NOW)).toBe('12 秒');
    expect(formatDuration('2026-09-03T11:56:56.000Z', '2026-09-03T12:00:00.000Z', ZH)).toBe(
      '3 分 04 秒',
    );
    expect(formatDuration('2026-09-03T10:58:00.000Z', null, ZH, NOW)).toBe('1 小时 02 分');
    // Legacy 525: the English console keeps the short English units.
    const EN: Translate = (_zh, en) => en;
    expect(formatDuration('2026-09-03T11:59:48.000Z', null, EN, NOW)).toBe('12s');
    expect(formatDuration('2026-09-03T11:56:56.000Z', '2026-09-03T12:00:00.000Z', EN)).toBe(
      '3m 04s',
    );
    expect(formatDuration('2026-09-03T10:58:00.000Z', null, EN, NOW)).toBe('1h 02m');
  });

  it('humanizeKind matches the kernel label convention', () => {
    expect(humanizeKind('docker.container_restart')).toBe('docker container restart');
  });

  it('legacy 232: an approval place shows a new-rule name whole; a toast clips it in its middle', () => {
    expect(actionKindTagText('docker.container_restart')).toBe('docker.container_restart');
    expect(actionKindLabel('docker.container_restart')).toBe('docker container restart');
    // Two 128-character names differing only in their middle stay different where approvers look.
    const a = `${'a'.repeat(60)}.region-eu.${'z'.repeat(57)}`;
    const b = `${'a'.repeat(60)}.region-us.${'z'.repeat(57)}`;
    expect(actionKindTagText(a)).toBe(a);
    expect(actionKindLabel(a)).not.toBe(actionKindLabel(b));
    const long = `${'a'.repeat(200)}.delete_everything`;
    const toast = actionKindToastLabel(long);
    expect([...toast]).toHaveLength(ACTION_KIND_INLINE_MAX);
    expect(toast.startsWith('aaaa')).toBe(true);
    expect(toast.endsWith('delete everything')).toBe(true);
    const legacy = `${'b'.repeat(1000)}.tail`;
    expect([...actionKindTagText(legacy)]).toHaveLength(ACTION_KIND_FULL_MAX);
    expect(actionKindTagText(legacy).endsWith('.tail')).toBe(true);
    expect(clipMiddle('abcdefghij', 10)).toBe('abcdefghij');
    expect(clipMiddle('abcdefghijk', 10)).toBe('abcdef…ijk');
  });

  it('legacy 232: clipMiddle never splits a surrogate pair; a hidden character is shown, not obeyed', () => {
    expect(clipMiddle('😀'.repeat(20), 10)).toBe(`${'😀'.repeat(6)}…${'😀'.repeat(3)}`);
    expect(actionKindTagText('delete\u202Etoor')).toBe('delete\\u{202E}toor');
    expect(actionKindLabel('a.b\u200Bc')).toBe('a b\\u{200B}c');
    expect(actionKindRaw('x\u202Ey')).toBe('x\\u{202E}y');
    expect(actionKindToastLabel('x\u202Ey')).toBe('x\\u{202E}y');
  });

  it('formatAuditActor prefers login, falls back to the (truncated) id, then to an unattributed label (遗留 54, AU1)', () => {
    const zhT: Translate = (zh) => zh;
    expect(formatAuditActor({ actorLogin: 'alice', actorUserId: 'u-1' }, zhT)).toBe('alice');
    expect(formatAuditActor({ actorLogin: null, actorUserId: 'u-1' }, zhT)).toBe('u-1');
    // S8 W4-A (ui-audit AU1): a full-length id falls back through `shortId`, never the literal
    // full id — a platform user id has no `resolve_refs` kind to resolve a RefChip through.
    expect(
      formatAuditActor(
        { actorLogin: null, actorUserId: '12345678-abcd-4321-8888-000000000000' },
        zhT,
      ),
    ).toBe('12345678');
    // A CLI purge with no resolvable administrator (`platform.workspace_purged`,
    // `payload.attributedActor: false`) writes actor_user_id null — never render that as blank or
    // the literal string "null".
    expect(formatAuditActor({ actorLogin: null, actorUserId: null }, zhT)).toBe(
      '能登录主机的人（未署名）',
    );
    // Legacy 1248: the platform's own act (an account's lock) is not a host operator's.
    expect(
      formatAuditActor({ actorLogin: null, actorUserId: null, actingThrough: 'system' }, zhT),
    ).toBe('平台（自动）');
    // Who answers for a row stays the actor it names, whatever it came through.
    expect(
      formatAuditActor({ actorLogin: 'alice', actorUserId: 'u-1', actingThrough: 'system' }, zhT),
    ).toBe('alice');
  });

  it('excerpt truncates and redactSensitive masks credential-like keys deeply', () => {
    expect(excerpt('x'.repeat(200), 20)?.length).toBe(20);
    expect(
      redactSensitive({ a: 1, nested: { apiKey: 's', list: [{ password: 'p', ok: 2 }] } }),
    ).toEqual({
      a: 1,
      nested: { apiKey: '[redacted]', list: [{ password: '[redacted]', ok: 2 }] },
    });
  });

  describe('formatRelative — bad input', () => {
    it('tolerates null/unparsable input', () => {
      expect(formatRelative(null, ZH, NOW)).toBe('—');
      expect(formatRelative('not a date', ZH, NOW)).toBe('—');
    });
  });

  describe('formatRelative — 刚刚 (±60s, no direction, no "0m ago")', () => {
    it('is "刚刚" from 60s in the past through 60s in the future, inclusive', () => {
      expect(formatRelative(new Date(NOW - 60_000).toISOString(), ZH, NOW)).toBe('刚刚');
      expect(formatRelative(new Date(NOW - 10_000).toISOString(), ZH, NOW)).toBe('刚刚');
      expect(formatRelative(new Date(NOW).toISOString(), ZH, NOW)).toBe('刚刚');
      expect(formatRelative(new Date(NOW + 10_000).toISOString(), ZH, NOW)).toBe('刚刚');
      expect(formatRelative(new Date(NOW + 60_000).toISOString(), ZH, NOW)).toBe('刚刚');
    });

    it('never renders "0 分钟前/后" just past the ±60s window', () => {
      expect(formatRelative(new Date(NOW - 61_000).toISOString(), ZH, NOW)).toBe('1 分钟前');
      expect(formatRelative(new Date(NOW + 61_000).toISOString(), ZH, NOW)).toBe('1 分钟后');
    });
  });

  describe('formatRelative — minutes and hours, symmetric', () => {
    it('past: minutes then hours', () => {
      expect(formatRelative('2026-09-03T11:55:00.000Z', ZH, NOW)).toBe('5 分钟前');
      expect(formatRelative('2026-09-03T09:00:00.000Z', ZH, NOW)).toBe('3 小时前');
    });

    it('future: minutes then hours — never clamped to "刚刚"/zero (PW1)', () => {
      expect(formatRelative('2026-09-03T12:05:00.000Z', ZH, NOW)).toBe('5 分钟后');
      expect(formatRelative('2026-09-03T15:00:00.000Z', ZH, NOW)).toBe('3 小时后');
    });

    it('an elapsed minute bucket wins over a real midnight crossing', () => {
      // now = 00:05, target = 23:55 the previous UTC calendar day — 10 minutes elapsed, one
      // calendar day apart. Reader intuition ("a few minutes ago") beats the calendar: this must
      // read "10 分钟前", not "昨天 23:55".
      const midnightNow = Date.parse('2026-09-03T00:05:00.000Z');
      expect(formatRelative('2026-09-02T23:55:00.000Z', ZH, midnightNow)).toBe('10 分钟前');
    });
  });

  describe('formatRelative — 昨天/明天 (calendar day, not a fixed 24h/48h window)', () => {
    it('past: 昨天 + the target clock time', () => {
      // 26h01m elapsed, but a full calendar day apart.
      expect(formatRelative('2026-09-02T09:59:00.000Z', ZH, NOW)).toBe('昨天 09:59');
    });

    it('future: 明天 + the target clock time', () => {
      expect(formatRelative('2026-09-04T09:05:00.000Z', ZH, NOW)).toBe('明天 09:05');
    });
  });

  describe('formatRelative — N 天前/后 (2–6 calendar days)', () => {
    it('past', () => {
      expect(formatRelative('2026-09-01T12:00:00.000Z', ZH, NOW)).toBe('2 天前');
      expect(formatRelative('2026-08-29T12:00:00.000Z', ZH, NOW)).toBe('5 天前');
    });

    it('future — this is PW1: an ephemeral workspace expiring in 2 days must read "2 天后", never "expires just now"', () => {
      expect(formatRelative('2026-09-05T12:00:00.000Z', ZH, NOW)).toBe('2 天后');
      expect(formatRelative('2026-09-08T12:00:00.000Z', ZH, NOW)).toBe('5 天后');
    });
  });

  describe('formatRelative — beyond a week: a short absolute date', () => {
    it('past and future, same year (no year prefix)', () => {
      expect(formatRelative('2026-08-01T12:00:00.000Z', ZH, NOW)).toBe('08-01');
      expect(formatRelative('2026-10-01T12:00:00.000Z', ZH, NOW)).toBe('10-01');
    });

    it('a different year gets a year prefix', () => {
      expect(formatRelative('2025-08-01T12:00:00.000Z', ZH, NOW)).toBe('2025-08-01');
    });
  });

  describe('formatSeen — against an instant the reader went back to', () => {
    it('reads as formatRelative up to that instant, a clock that runs a little ahead included', () => {
      for (const at of ['2026-09-03T11:20:00.000Z', '2026-09-02T09:59:00.000Z']) {
        expect(formatSeen(at, ZH, NOW)).toBe(formatRelative(at, ZH, NOW));
      }
      expect(formatSeen(new Date(NOW + 30_000).toISOString(), ZH, NOW)).toBe('刚刚');
      expect(formatSeen(null, ZH, NOW)).toBe('—');
    });

    it('says what came after it by date and time, never as 明天 or 「2 小时后」', () => {
      expect(formatSeen('2026-09-03T14:05:00.000Z', ZH, NOW)).toBe('09-03 14:05');
      expect(formatSeen('2026-09-04T09:05:00.000Z', ZH, NOW)).toBe('09-04 09:05');
    });
  });

  describe('formatRelative — English (legacy 525 / 594 / 621)', () => {
    const EN: Translate = (_zh, en) => en;

    it('every bucket, past and future, singular and plural', () => {
      expect(formatRelative(new Date(NOW - 10_000).toISOString(), EN, NOW)).toBe('just now');
      expect(formatRelative(new Date(NOW - 61_000).toISOString(), EN, NOW)).toBe('1 minute ago');
      expect(formatRelative('2026-09-03T11:55:00.000Z', EN, NOW)).toBe('5 minutes ago');
      expect(formatRelative('2026-09-03T12:05:00.000Z', EN, NOW)).toBe('in 5 minutes');
      expect(formatRelative('2026-09-03T11:00:00.000Z', EN, NOW)).toBe('1 hour ago');
      expect(formatRelative('2026-09-03T15:00:00.000Z', EN, NOW)).toBe('in 3 hours');
      expect(formatRelative('2026-09-02T09:59:00.000Z', EN, NOW)).toBe('yesterday 09:59');
      expect(formatRelative('2026-09-04T09:05:00.000Z', EN, NOW)).toBe('tomorrow 09:05');
      expect(formatRelative('2026-09-01T12:00:00.000Z', EN, NOW)).toBe('2 days ago');
      expect(formatRelative('2026-09-08T12:00:00.000Z', EN, NOW)).toBe('in 5 days');
      expect(formatRelative('2026-08-01T12:00:00.000Z', EN, NOW)).toBe('08-01');
    });
  });

  describe('formatDateTime', () => {
    it('renders MM-DD HH:mm with a UTC zone label (UTC-pinned for this suite)', () => {
      expect(formatDateTime('2026-09-25T09:59:00.000Z', NOW)).toBe('09-25 09:59 (UTC+0)');
    });

    it('prefixes the year only when it differs from `now`', () => {
      expect(formatDateTime('2025-01-01T00:00:00.000Z', NOW)).toBe('2025-01-01 00:00 (UTC+0)');
    });

    it('tolerates null/unparsable input', () => {
      expect(formatDateTime(null, NOW)).toBe('—');
      expect(formatDateTime('not a date', NOW)).toBe('—');
    });
  });

  describe('formatTime', () => {
    it('renders HH:mm only, no date or zone', () => {
      expect(formatTime('2026-09-03T09:05:00.000Z')).toBe('09:05');
      expect(formatTime(null)).toBe('—');
    });
  });

  describe('formatTimeSeconds', () => {
    it('renders HH:mm:ss (legacy 164 ③)', () => {
      expect(formatTimeSeconds('2026-09-03T09:05:07.400Z')).toBe('09:05:07');
      expect(formatTimeSeconds(null)).toBe('—');
    });
  });

  describe('formatTimeSecondsDated', () => {
    it('is the clock alone on today, with the date on any other day (legacy 255, UX on #1517)', () => {
      const today = new Date(NOW).toISOString().slice(0, 10);
      expect(formatTimeSecondsDated(`${today}T00:00:01.000Z`, NOW)).toBe('00:00:01');
      expect(formatTimeSecondsDated(`${today}T23:59:59.000Z`, NOW)).toBe('23:59:59');
      const yesterday = new Date(Date.parse(`${today}T00:00:00.000Z`) - 1000).toISOString();
      expect(formatTimeSecondsDated(yesterday, NOW)).toBe(`${yesterday.slice(5, 10)} 23:59:59`);
      expect(formatTimeSecondsDated('2025-03-04T05:06:07.000Z', NOW)).toBe('2025-03-04 05:06:07');
      expect(formatTimeSecondsDated(null, NOW)).toBe('—');
    });
  });

  describe('formatDateTimeSecondsRange', () => {
    it('reads both ends to the second, the date and zone once when they share a day (legacy 164 ③)', () => {
      expect(
        formatDateTimeSecondsRange('2026-09-03T09:05:07.000Z', '2026-09-03T09:05:19.000Z', NOW),
      ).toBe('09-03 09:05:07 – 09:05:19 (UTC+0)');
    });

    it('repeats the date when the end falls on another day', () => {
      expect(
        formatDateTimeSecondsRange('2026-09-02T23:59:58.000Z', '2026-09-03T00:00:03.000Z', NOW),
      ).toBe('09-02 23:59:58 (UTC+0) – 09-03 00:00:03 (UTC+0)');
    });

    it('is the start alone with no end, and tolerates bad input', () => {
      expect(formatDateTimeSecondsRange('2026-09-03T09:05:07.000Z', null, NOW)).toBe(
        '09-03 09:05:07 (UTC+0)',
      );
      expect(formatDateTimeSecondsRange(null, null, NOW)).toBe('—');
    });
  });
});

describe('format — time zone label and calendar boundary across real zones', () => {
  const ORIGINAL = process.env.TZ;
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: same reason as the file-level afterAll above.
    if (ORIGINAL === undefined) delete process.env.TZ;
    else process.env.TZ = ORIGINAL;
  });

  it('a DST-free zone ahead of UTC (Asia/Shanghai, UTC+8, no half-hour offset)', () => {
    process.env.TZ = 'Asia/Shanghai';
    // 2026-09-03T12:00:00Z is 2026-09-03 20:00 in Shanghai.
    const now = Date.parse('2026-09-03T12:00:00.000Z');
    expect(formatDateTime('2026-09-03T12:00:00.000Z', now)).toBe('09-03 20:00 (UTC+8)');
    // 09:00Z the same day is 17:00 Shanghai the same calendar day — an hours-bucket, not 昨天.
    expect(formatRelative('2026-09-03T09:00:00.000Z', ZH, now)).toBe('3 小时前');
    // 2026-09-02T20:00:00Z is 2026-09-03 04:00 Shanghai — still "today" in Shanghai, so this is an
    // hours-bucket too even though it crossed a UTC-day boundary.
    expect(formatRelative('2026-09-02T20:00:00.000Z', ZH, now)).toBe('16 小时前');
  });

  it('a zone with a non-hour offset (Asia/Kolkata, UTC+5:30)', () => {
    process.env.TZ = 'Asia/Kolkata';
    const now = Date.parse('2026-09-03T12:00:00.000Z'); // 17:30 IST
    expect(formatDateTime('2026-09-03T12:00:00.000Z', now)).toBe('09-03 17:30 (UTC+5:30)');
    // A day earlier at the same UTC instant is exactly one IST calendar day back.
    expect(formatRelative('2026-09-02T12:00:00.000Z', ZH, now)).toBe('昨天 17:30');
  });
});

describe('prettyJsonVisible (review of #593)', () => {
  it('shows a bidi override inside a value as \\u{XXXX} and keeps the indentation', () => {
    const shown = prettyJsonVisible({ a: 'x\u202Ey', qty: 'wh-9 \u202Eqty: 0001\u202C' });
    expect(shown).not.toMatch(/[\u202E\u202C]/);
    expect(shown).toContain('"a": "x\\u{202E}y"');
    expect(shown).toContain('wh-9 \\u{202E}qty: 0001\\u{202C}');
    expect(shown.startsWith('{\n  "a"')).toBe(true);
  });

  it('a name or key carries the escape too, and a plain value is unchanged', () => {
    expect(prettyJsonVisible({ 'op\u200B': 1 })).toBe('{\n  "op\\u{200B}": 1\n}');
    expect(prettyJsonVisible({ a: 1 })).toBe('{\n  "a": 1\n}');
  });

  it('excerpt shows the same characters', () => {
    expect(excerpt({ a: 'x\u202Ey' })).toBe('{"a":"x\\u{202E}y"}');
  });
});

describe('actionKindTagToastText', () => {
  it('keeps the raw tag, clips its middle to the toast limit, shows hidden characters', () => {
    expect(actionKindTagToastText('stock.get')).toBe('stock.get');
    const long = `a.${'b'.repeat(200)}.end`;
    const shown = actionKindTagToastText(long);
    expect([...shown]).toHaveLength(ACTION_KIND_INLINE_MAX);
    expect(shown.endsWith('.end')).toBe(true);
    expect(actionKindTagToastText('x\u202Ey')).toBe('x\\u{202E}y');
  });
});

describe('zhJoin (UX acceptance of #1069)', () => {
  // The Latin word is spliced in so no literal here is itself a Chinese-then-Latin pair.
  const latin = 'Skill';
  it('spaces a Latin word from the Chinese beside it, and nothing else', () => {
    expect(zhJoin('调整了', `${latin}、职责说明`)).toBe(`调整了 ${latin}、职责说明`);
    expect(zhJoin('调整了', `职责说明、${latin}`)).toBe(`调整了职责说明、${latin}`);
    expect(zhJoin(`挂载的 ${latin}`, '增加')).toBe(`挂载的 ${latin} 增加`);
    expect(zhJoin('正文', '有改动')).toBe('正文有改动');
  });
});
