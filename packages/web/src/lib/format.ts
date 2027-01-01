import { maskSecretFields, visibleJson, visibleText } from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/format: display formatting for ids, times and durations. Pure; every function takes an
 * optional `now` so tests are deterministic.
 *
 * Time formatting (S8 W1-A2, docs/development-tasks.md §5e, audit S9/PW1): one formatter family,
 * zh-CN, rendered in the browser's own time zone (never a fixed zone — the console has no way to
 * know the operator's zone otherwise) but every *absolute* timestamp is labelled with that zone
 * (`formatDateTime`), because the host the console is proxied to often runs in a different zone
 * than the browser viewing it (audit S9: "浏览器在 PDT，主机在 CST"). `formatRelative` is
 * symmetric — past "N 分钟/小时前", future "N 分钟/小时后" — because a future instant (an ephemeral
 * workspace's `expiresAt`, PW1) must never render as "just now"/"刚刚": the old implementation
 * clamped `now - ms` to a `Math.max(0, …)` floor, which made every future timestamp render as the
 * nearest-to-zero bucket regardless of how far in the future it actually was.
 */

/** First 8 characters — enough to tell uuids apart in a list; the full id is a hover/copy away. */
export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function parse(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? undefined : ms;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Midnight (local time) of the calendar day containing `ms` — the boundary `formatRelative` uses
 *  for its "昨天"/"明天" bucket. Local `Date` accessors/mutators, so this follows the runtime's own
 *  zone (and its DST rules, if any) rather than a fixed 86_400_000ms day length. */
function localDayStart(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** `UTC+8` / `UTC+5:30` / `UTC-3` / `UTC+0` — the runtime's own zone offset at `ms` (computed per
 *  instant, not once, so a DST transition between two timestamps is reflected correctly), for the
 *  label `formatDateTime` appends to every absolute timestamp. */
function timeZoneLabel(ms: number): string {
  const offsetMin = -new Date(ms).getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${pad2(m)}` : ''}`;
}

/** `MM-DD` (or `YYYY-MM-DD` when `ms` falls in a year other than `now`'s) — the compact calendar
 *  date shared by `formatDateTime` and `formatRelative`'s beyond-a-week fallback. */
function formatShortDate(ms: number, now: number): string {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return sameYear
    ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * "刚刚" (±60s of `now`) / "N 分钟前" / "N 小时前" / "昨天 17:59" / "N 天前" / a short date beyond a
 * week — mirrored for the future: "N 分钟后" / "N 小时后" / "明天 17:59" / "N 天后" / a short date.
 * In English (legacy 525 / 594 / 621): "just now" / "5 minutes ago" / "3 hours ago" /
 * "yesterday 17:59" / "3 days ago", and "in 5 minutes" / "tomorrow 17:59" / "in 3 days" ahead.
 * `t` is required, so no caller can forget the reader's language.
 *
 * Bucket order: an elapsed-time window (minutes, then hours) is checked *before* the calendar-day
 * comparison, so a timestamp from 23:55 yesterday sent 10 minutes ago still reads "10 分钟前" (the
 * reader's intuition — "a few minutes ago" — wins over the midnight crossing); only once elapsed
 * time reaches a full hour does a calendar-day difference of exactly ±1 switch to "昨天"/"明天" +
 * the target's own clock time. "刚刚" has no direction — within ±60s the two are indistinguishable
 * to a human reader — and the minute bucket only starts once a full minute has elapsed, so a "0m
 * ago"/"0 分钟前" (the audit's other S9 complaint) cannot occur.
 */
export function formatRelative(
  iso: string | null | undefined,
  t: Translate,
  now: number = Date.now(),
): string {
  const ms = parse(iso);
  if (ms === undefined) return '—';
  const diff = now - ms; // > 0 past, < 0 future
  const absDiff = Math.abs(diff);
  if (absDiff <= 60_000) return t('刚刚', 'just now');

  const absMinutes = Math.floor(absDiff / 60_000);
  if (absMinutes < 60) return ago(t, diff > 0, absMinutes, '分钟', 'minute');

  const dayDiff = Math.round((localDayStart(now) - localDayStart(ms)) / 86_400_000);
  if (dayDiff === 0) return ago(t, diff > 0, Math.floor(absDiff / 3_600_000), '小时', 'hour');

  if (dayDiff === 1 || dayDiff === -1) {
    const target = new Date(ms);
    const clock = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
    return dayDiff === 1
      ? t(`昨天 ${clock}`, `yesterday ${clock}`)
      : t(`明天 ${clock}`, `tomorrow ${clock}`);
  }
  if (Math.abs(dayDiff) >= 2 && Math.abs(dayDiff) <= 6)
    return ago(t, dayDiff > 0, Math.abs(dayDiff), '天', 'day');
  return formatShortDate(ms, now);
}

/** `N 分钟前` / `N 分钟后`; `N minute(s) ago` / `in N minute(s)`. */
function ago(t: Translate, past: boolean, n: number, zhUnit: string, enUnit: string): string {
  const en = `${n} ${enUnit}${n === 1 ? '' : 's'}`;
  return past ? t(`${n} ${zhUnit}前`, `${en} ago`) : t(`${n} ${zhUnit}后`, `in ${en}`);
}

/** The Chinese half of `t(zh, en)` — for a test, or a caller that has no reader's language. */
export const ZH: Translate = (zh) => zh;

/** Full local date-time for detail views and `title` attributes — compact (`MM-DD HH:mm`, no
 *  seconds: minute precision is enough for an operator scanning a list; the adjacent
 *  `formatRelative` label or a second look at `formatDuration` covers sub-minute ordering when it
 *  matters) with the runtime's own zone labelled, e.g. `09-25 17:59 (UTC+8)` — the host this
 *  console is proxied to can run in a different zone than the browser viewing it (audit S9), so
 *  the label is never omitted. Year is shown only when `iso` falls in a year other than `now`'s. */
export function formatDateTime(iso: string | null | undefined, now: number = Date.now()): string {
  const ms = parse(iso);
  if (ms === undefined) return '—';
  const d = new Date(ms);
  const timePart = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return `${formatShortDate(ms, now)} ${timePart} (${timeZoneLabel(ms)})`;
}

/** `formatRelative` against an instant the reader went back to: what happened after that instant is
 *  said by its date and time, since 「明天」 there is a day that is already over. */
export function formatSeen(iso: string | null | undefined, t: Translate, asOf: number): string {
  const ms = parse(iso);
  if (ms === undefined || iso == null || ms <= asOf + 60_000) return formatRelative(iso, t, asOf);
  return `${formatShortDate(ms, asOf)} ${formatTime(iso)}`;
}

/** Clock time only (`HH:mm`, local zone, no date/zone label) — for an inline per-message
 *  timestamp that already sits next to a full `formatDateTime` in its `title` tooltip (S8 W1-A2,
 *  `components/ChatPage.tsx`'s message rows). */
export function formatTime(iso: string | null | undefined): string {
  const ms = parse(iso);
  if (ms === undefined) return '—';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Clock time to the second (`HH:mm:ss`, local zone) — for a step that can start and end within
 *  one minute (legacy 164 ③: a tool call's start). */
export function formatTimeSeconds(iso: string | null | undefined): string {
  const ms = parse(iso);
  if (ms === undefined) return '—';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** `HH:mm:ss` on `now`'s local day, `MM-DD HH:mm:ss` on any other (`YYYY-MM-DD HH:mm:ss` in another
 *  year) — for a time read long after it happened, where the clock alone could be any day (legacy
 *  255, UX review on #1517: the audit page's tool calls of a Turn that may be days old or cross
 *  midnight). */
export function formatTimeSecondsDated(
  iso: string | null | undefined,
  now: number = Date.now(),
): string {
  const ms = parse(iso);
  if (ms === undefined) return '—';
  const clock = formatTimeSeconds(iso);
  return localDayStart(ms) === localDayStart(now) ? clock : `${formatShortDate(ms, now)} ${clock}`;
}

/** `MM-DD HH:mm:ss – HH:mm:ss (UTC+8)` — a span that usually starts and ends within a minute, to the
 *  second (legacy 164 ③: a tool call's hover). The end repeats its date (and the zone label shows
 *  on both sides) only when it falls on another day or in another offset; with no end it is the
 *  start alone. */
export function formatDateTimeSecondsRange(
  startIso: string | null | undefined,
  endIso?: string | null,
  now: number = Date.now(),
): string {
  const start = parse(startIso);
  if (start === undefined) return '—';
  const startText = `${formatShortDate(start, now)} ${formatTimeSeconds(startIso)}`;
  const end = parse(endIso);
  if (end === undefined) return `${startText} (${timeZoneLabel(start)})`;
  const sameDay = localDayStart(start) === localDayStart(end);
  const sameZone = timeZoneLabel(start) === timeZoneLabel(end);
  if (sameDay && sameZone)
    return `${startText} – ${formatTimeSeconds(endIso)} (${timeZoneLabel(start)})`;
  return `${startText} (${timeZoneLabel(start)}) – ${formatShortDate(end, now)} ${formatTimeSeconds(endIso)} (${timeZoneLabel(end)})`;
}

/** "12 秒" / "3 分 04 秒" / "1 小时 02 分" between two instants — "12s" / "3m 04s" / "1h 02m" in
 *  English (legacy 525: it was the English form in both) — `end` absent is an elapsed time. */
export function formatDuration(
  startIso: string | null | undefined,
  endIso: string | null | undefined,
  t: Translate,
  now: number = Date.now(),
): string {
  const start = parse(startIso);
  if (start === undefined) return '—';
  const end = parse(endIso) ?? now;
  const total = Math.max(0, Math.floor((end - start) / 1000));
  if (total < 60) return t(`${total} 秒`, `${total}s`);
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  if (m < 60) return t(`${m} 分 ${s} 秒`, `${m}m ${s}s`);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  return t(`${h} 小时 ${mm} 分`, `${h}h ${mm}m`);
}

/** `formatDuration` for one quick step: under ten seconds it keeps a decimal ("0.8 秒"), so a call
 *  that took part of a second does not read "0 秒". */
export function formatStepDuration(
  startIso: string | null | undefined,
  endIso: string | null | undefined,
  t: Translate,
): string {
  const start = parse(startIso);
  const end = parse(endIso);
  if (start === undefined || end === undefined || end - start >= 9950 || end < start)
    return formatDuration(startIso, endIso, t);
  const seconds = ((end - start) / 1000).toFixed(1);
  return t(`${seconds} 秒`, `${seconds}s`);
}

/** `formatDuration` for a run of steps: whole seconds, and a decimal only where there is not one. */
export function formatStepsDuration(startIso: string, endIso: string, t: Translate): string {
  const took = Date.parse(endIso) - Date.parse(startIso);
  return (took < 1000 ? formatStepDuration : formatDuration)(startIso, endIso, t);
}

/** The day a message was sent, over the first one of that day: 今天 / 昨天 / `MM-DD` (with the year
 *  when it is not this one). */
export function formatDay(iso: string, t: Translate, now: number = Date.now()): string {
  const ms = parse(iso);
  if (ms === undefined) return '—';
  const days = Math.round((localDayStart(now) - localDayStart(ms)) / 86_400_000);
  if (days === 0) return t('今天', 'Today');
  if (days === 1) return t('昨天', 'Yesterday');
  return formatShortDate(ms, now);
}

/** Whether two instants fall on one local day. */
export function isSameDay(a: string, b: string): boolean {
  const first = parse(a);
  const second = parse(b);
  return (
    first === undefined || second === undefined || localDayStart(first) === localDayStart(second)
  );
}

/** `docker.container_restart` → `docker container restart` (the kernel's own label convention,
 *  `application/linkage/content.ts`). */
export function humanizeKind(kind: string): string {
  return kind.replace(/[._-]+/g, ' ').trim() || kind;
}

/** Legacy 232: the longest an action kind is shown where an approver decides on it — the queue
 *  rows, the approval cards, the detail title, the confirm lines and the "always allow" sentence.
 *  Every new Operation name is at most 128 characters (`OPERATION_NAME_MAX`), so this shows a new
 *  name whole, wrapping: an approver always sees which action they decide on, wherever two names
 *  differ. Only a name written before that rule can be longer; it is cut in its middle here and
 *  shown whole in the detail's own 「能力」 field and as the hover title. */
export const ACTION_KIND_FULL_MAX = 512;

/** Legacy 232: the longest an action kind is shown in a toast, after the decision was made. */
export const ACTION_KIND_INLINE_MAX = 80;

/** `text` clipped to `max` code points by cutting its middle (never inside a surrogate pair): the
 *  head and the tail both stay, so two long names that differ only at the end still read
 *  differently. */
export function clipMiddle(text: string, max: number): string {
  const points = [...text];
  if (points.length <= max) return text;
  const tail = Math.floor((max - 1) / 3);
  return `${points.slice(0, max - 1 - tail).join('')}…${points.slice(points.length - tail).join('')}`;
}

/** An action kind exactly as stored, with what a reader cannot see (a bidi override, a
 *  zero-width or control character) shown as `\u{XXXX}` — for the hover title and the 「能力」
 *  field (legacy 232: a name written before the name rule may carry one). */
export function actionKindRaw(kind: string): string {
  return visibleText(kind);
}

/** An action kind for an approval place: `humanizeKind`, made visible, whole up to
 *  `ACTION_KIND_FULL_MAX` (legacy 232). Two raw tags can humanize alike (`a.b`, `a_b`), so every
 *  place that shows this also carries the raw tag as its hover title, or shows it beside. */
export function actionKindLabel(kind: string): string {
  return visibleText(clipMiddle(humanizeKind(kind), ACTION_KIND_FULL_MAX));
}

/** The raw action kind, made visible, whole up to `ACTION_KIND_FULL_MAX`, for a chip or a
 *  sentence that names it as is (legacy 232). */
export function actionKindTagText(kind: string): string {
  return visibleText(clipMiddle(kind, ACTION_KIND_FULL_MAX));
}

/** `actionKindTagText`, clipped to `ACTION_KIND_INLINE_MAX`, for a toast that names the raw tag
 *  (the catalog, where the exact name is what was published — review of #593). */
export function actionKindTagToastText(kind: string): string {
  return visibleText(clipMiddle(kind, ACTION_KIND_INLINE_MAX));
}

/** `actionKindLabel`, clipped to `ACTION_KIND_INLINE_MAX`, for a toast (legacy 232). */
export function actionKindToastLabel(kind: string): string {
  return visibleText(clipMiddle(humanizeKind(kind), ACTION_KIND_INLINE_MAX));
}

/** A platform audit row's actor, for display: the login when known, else the id (S8 W4-A ui-audit
 *  AU1/S10: truncated via `shortId` rather than shown in full — a raw platform user id has no
 *  `resolve_refs` kind to resolve through, unlike every workspace-scope reference this console
 *  already routes through `RefChip`, so the least this helper can do is stop being a literal full
 *  UUID in rendered text), else — 遗留 54 (`packages/kernel/src/application/platform/
 *  purge-workspace.ts`) — an operator-CLI purge with no resolvable administrator writes
 *  `actorUserId: null` rather than skipping the row. Never render that as a blank chip or `"null"`
 *  (a template literal would otherwise stringify it verbatim). A row with no actor that acts through
 *  `system` is the platform's own act (an account's lock, legacy 1248), not a host operator's. Structurally typed (not
 *  `PlatformAuditRecordWire`) to keep this module dependency-free, same as every other helper
 *  here. */
export function formatAuditActor(
  row: {
    readonly actorLogin: string | null;
    readonly actorUserId: string | null;
    readonly actingThrough?: string | null;
  },
  t: Translate,
): string {
  if (row.actorLogin) return row.actorLogin;
  if (row.actorUserId) return shortId(row.actorUserId);
  if (row.actingThrough === 'system') return t('平台（自动）', 'Platform (automatic)');
  return t('能登录主机的人（未署名）', 'Host operator (unattributed)');
}

/** 「挂载的 Skill 增加」, 「带来的 Skill 版本」, 「正文有改动」, 「调整了 Skill」: a space only where a
 *  Latin word meets Chinese. */
export function zhJoin(head: string, tail: string): string {
  return /[A-Za-z0-9]$/.test(head) || /^[A-Za-z0-9]/.test(tail)
    ? `${head} ${tail}`
    : `${head}${tail}`;
}

/** Pretty JSON, or the raw string when the value is not serializable. */
export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** `prettyJson` for display: a format character or line separator inside a value (a bidi override
 *  that would reorder `0001` into `1000`) is shown as `\u{XXXX}` — review of #593. Every JSON block
 *  people read goes through this; an editor's own text (`JsonEditor`) keeps `prettyJson`, so saving
 *  never writes the escapes back. */
export function prettyJsonVisible(value: unknown): string {
  try {
    const json = JSON.stringify(value, null, 2);
    return json !== undefined ? visibleJson(json) : visibleText(String(value));
  } catch {
    return visibleText(String(value));
  }
}

/** One-line excerpt of arbitrary JSON, for list rows — unseen characters shown as `\u{XXXX}`. */
export function excerpt(value: unknown, max = 120): string | undefined {
  if (value === null || value === undefined) return undefined;
  const text = visibleText(typeof value === 'string' ? value : JSON.stringify(value));
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Deep-copies `value` with every string and number under a secret-named field replaced by
 *  `[redacted]` (`@nexttime/shared`'s `maskSecretFields`). It is the kernel's own field rule: on an
 *  approval, every value hidden here is one the kernel counted and asks the approver to confirm
 *  (decision 2026-10-09 "二次确认"); values that only look like a secret under an ordinary name
 *  stay visible there so the approver can read what they confirm. Display-only defence elsewhere
 *  (audit payloads, object properties). */
export function redactSensitive(value: unknown): unknown {
  return maskSecretFields(value);
}

/** An audit row's payload as the audit pages show it (legacy 420): `redactSensitive` over every
 *  field but the kernel's own `credentialReview` record (`{suspectedSecretValues,
 *  suspectedSecretPaths?, confirmed?}`). Its names name a secret and its values are a count, field
 *  paths and a flag — the field rule would show them as `[redacted]`, a mask that hides nothing
 *  (`AuditPayloadNotes` says them in words). A governance setting named after a secret
 *  (`credentialMode: "shared"`, `passwordMinLength: 12`; legacy 606, 194) is shown by the field
 *  rule itself (`isGovernanceSettingValue` in `@nexttime/shared`), as the kernel shows it. The
 *  kernel already reads the payload out masked (`shownAuditPayload`). */
export function auditPayloadShown(payload: unknown): unknown {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return redactSensitive(payload);
  }
  return Object.fromEntries(
    Object.entries(payload).map(([key, inner]) => [
      key,
      // Masked with its own key, so a top-level secret-named field is hidden as a nested one is.
      key === 'credentialReview'
        ? inner
        : (redactSensitive({ [key]: inner }) as Record<string, unknown>)[key],
    ]),
  );
}

/** A digest as the console shows it: the algorithm prefix kept, 12 hex characters of the rest
 *  (`sha256:0123456789ab`, `v1:0123456789ab`). */
export function shortDigest(digest: string): string {
  const colon = digest.indexOf(':');
  return colon < 0 ? digest.slice(0, 12) : digest.slice(0, colon + 13);
}
