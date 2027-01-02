import {
  type GoalBudget,
  TRIGGER_REVISION_STATUS_VALUES,
  type TriggerActionWire,
  type TriggerDetailWire,
  type TriggerPauseReason,
  type TriggerRevisionStatus,
  type TriggerRevisionWire,
  type TriggerRunCause,
  type TriggerRunFailure,
  type TriggerRunSkipReason,
  type TriggerSchedule,
  type TriggerWire,
  visibleText,
} from '@nexttime/shared';
import type { ErrorOverrides } from './errors.js';
import { clipMiddle, formatDateTime, redactSensitive } from './format.js';
import { parameterRows, planSourceParameterText } from './goals.js';
import type { Translate } from './i18n.js';
import type { ChatMessage } from './ws-client.js';

/**
 * lib/triggers (S11 TR2b, C-006): a scheduled task (Trigger) in the reader's words — why it is
 * paused, what each run did, when it runs and what it starts — and what the reader may do to it
 * now. The kernel decides every one of these (`application/trigger/service.ts`, the TR1 contract
 * in `capabilities.ts`); this file only words them and offers no button the kernel would refuse
 * for who the reader is or what state the Trigger is in.
 */

type Pair = readonly [string, string];

function pick(pair: Pair, t: Translate): string {
  return t(pair[0], pair[1]);
}

const PAUSE_REASON: Readonly<Record<TriggerPauseReason, Pair>> = {
  requested: ['有人手动暂停了它', 'Someone paused it'],
  consecutive_failures: ['连续失败到了上限，平台暂停了它', 'It failed too many times in a row'],
  owner_authority_lost: [
    '创建人已不能运行它（角色变了，或被停用），平台暂停了它',
    'Its creator can no longer run it (their role changed, or they were disabled)',
  ],
  procedure_unpublished: [
    '它用的流程版本已下架，平台暂停了它',
    'The Procedure version it uses was withdrawn',
  ],
  platform_hold: ['平台关闭了定时任务', 'The platform turned scheduled tasks off'],
};

/** TR3b: a sentence's scheduled task is paused `procedure_unpublished` when the read-only Worker it
 *  pinned no longer qualifies; resuming keeps the pin, a change pins the current one. */
const PROMPT_WORKER_GONE: Pair = [
  '它钉住的只读 Worker 已不可用，平台暂停了它。修改并保存一次就会换成现在可用的，之后再恢复',
  'The read-only Worker it pinned is no longer available, so the platform paused it. Save it once from Change to pin the current one, then resume',
];

/** Why a paused Trigger is paused (`pauseReason`); `actionKind` tells a sentence's pinned Worker
 *  from a Procedure version when it is the one that is gone. */
export function triggerPauseReasonLabel(
  reason: TriggerPauseReason,
  t: Translate,
  actionKind?: TriggerActionWire['kind'],
): string {
  if (reason === 'procedure_unpublished' && actionKind === 'prompt') {
    return pick(PROMPT_WORKER_GONE, t);
  }
  return pick(PAUSE_REASON[reason], t);
}

/**
 * Why it is paused, naming who paused it when a person did (`requested`, #1718 UX P3-3): 你 for the
 * reader, the person's name (`nameOf`) for someone else, and a workspace owner's pause of someone
 * else's as the hold it is (`triggerHeld`). Only its creator or an owner pauses one, so a pause
 * that is no hold is its creator's. `null` when it is not paused for a reason.
 */
export function triggerPauseText(
  trigger: Pick<TriggerWire, 'status' | 'pauseReason' | 'pausedBy' | 'pausedByAuthority'> & {
    readonly action?: Pick<TriggerActionWire, 'kind'>;
  },
  readerId: string | null,
  nameOf: (principalId: string) => string | null,
  t: Translate,
): string | null {
  if (trigger.pauseReason === null) return null;
  if (trigger.pauseReason !== 'requested' || trigger.pausedBy === null) {
    return triggerPauseReasonLabel(trigger.pauseReason, t, trigger.action?.kind);
  }
  const held = triggerHeld(trigger);
  if (trigger.pausedBy === readerId) {
    return held ? t('你锁定了它', 'You hold it') : t('你暂停了它', 'You paused it');
  }
  const name = nameOf(trigger.pausedBy);
  if (held) {
    return name !== null
      ? t(`工作区所有者 ${name} 锁定了它`, `Workspace owner ${name} holds it`)
      : t('工作区所有者锁定了它', 'A workspace owner holds it');
  }
  return name !== null
    ? t(`${name} 暂停了它`, `${name} paused it`)
    : triggerPauseReasonLabel('requested', t);
}

const SKIP_REASON: Readonly<Record<TriggerRunSkipReason, Pair>> = {
  paused: ['定时任务已暂停', 'The scheduled task is paused'],
  owner_ineligible: ['创建人现在不能运行它', 'Its creator cannot run it now'],
  target_unpublished: ['它用的流程版本已下架', 'The Procedure version it uses was withdrawn'],
  overlap: ['上一次的目标还没结束', 'The goal its last run started has not ended'],
  daily_cap_unset: ['工作区没有设日成本上限', 'The workspace has no daily cost cap'],
  budget: ['工作区今天的花费已到日成本上限', 'The workspace reached today’s cost cap'],
  agents_paused: [
    '创建人的智能体被评测封存暂停了',
    'Its creator’s agents are paused by an evaluation hold',
  ],
  missed: ['平台停机时错过了这个时间', 'The platform was down at that time'],
};

/** RS2 (design §4, I-T5 `overlap`): what a run that stops for its person does to the times after it —
 *  said where a scheduled task is made and confirmed. A run of a Procedure also stops before its first
 *  step, on what the platform sees of its checks. */
export function pausedRunText(kind: TriggerWire['action']['kind'], t: Translate): string {
  return kind === 'procedure'
    ? t(
        '某次运行停下来等你决定时，之后每个时间点都会跳过，直到你处理完那一次；开工前的检查和流程写的不一样，也会让它停在第一步之前',
        'While a run waits for your decision, every later time is skipped until you deal with that run; it also stops before its first step when the checks looked at beforehand are not as the Procedure says',
      )
    : t(
        '某次运行停下来等你决定时，之后每个时间点都会跳过，直到你处理完那一次',
        'While a run waits for your decision, every later time is skipped until you deal with that run',
      );
}

/** Why a run was skipped (`skipReason`); `actionKind` as for {@link triggerPauseReasonLabel}. */
export function triggerSkipReasonLabel(
  reason: TriggerRunSkipReason,
  t: Translate,
  actionKind?: TriggerActionWire['kind'],
): string {
  if (reason === 'target_unpublished' && actionKind === 'prompt') {
    return t(
      '它钉住的只读 Worker 已不可用',
      'The read-only Worker it pinned is no longer available',
    );
  }
  return pick(SKIP_REASON[reason], t);
}

const FAILURE: Readonly<Record<TriggerRunFailure, Pair>> = {
  plan_refused: ['计划没有通过核对，目标没有建起来', 'Its plan was refused; no goal was made'],
  operation_changed: [
    '流程里的一个动作在流程发布后改过，目标没有建起来；给流程发布新版本，再让定时任务改用它',
    'An action in the Procedure changed after the Procedure was published, so no goal was made; publish a new version of the Procedure, then change the scheduled task to use it',
  ],
  internal_error: ['平台内部出错，目标没有建起来', 'The platform hit an internal error'],
};

/** Why a run could not start its goal (`failure`). */
export function triggerFailureLabel(failure: TriggerRunFailure, t: Translate): string {
  return pick(FAILURE[failure], t);
}

const CAUSE: Readonly<Record<TriggerRunCause, Pair>> = {
  schedule: ['到点', 'On schedule'],
  catch_up: ['补跑', 'Catch-up'],
  manual: ['立即运行', 'Run now'],
};

/** What made a run (`cause`). */
export function triggerRunCauseLabel(cause: TriggerRunCause, t: Translate): string {
  return pick(CAUSE[cause], t);
}

/** Why one run did not start its goal, or `null` for one that did. */
export function triggerRunNote(
  run: {
    readonly skipReason: TriggerRunSkipReason | null;
    readonly failure: TriggerRunFailure | null;
  },
  t: Translate,
  actionKind?: TriggerActionWire['kind'],
): string | null {
  if (run.skipReason !== null) return triggerSkipReasonLabel(run.skipReason, t, actionKind);
  if (run.failure !== null) return triggerFailureLabel(run.failure, t);
  return null;
}

// -------------------------------------------------------------------------------------------
// Time zones
// -------------------------------------------------------------------------------------------

/** The reader's own time zone (the form's default). */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The IANA names this browser knows, for the time zone field's suggestions (empty where it
 *  cannot list them; the kernel decides which it accepts). */
export function knownTimeZones(): readonly string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
  try {
    return typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : [];
  } catch {
    return [];
  }
}

interface WallParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/** The wall clock in `timeZone` at `instant` (throws on a name `Intl` does not know). */
function wallParts(instant: number, timeZone: string): WallParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** `2026-12-05 09:00`, the wall clock in `timeZone`, and the zone's name — the way a schedule is
 *  written, so a time reads the same here as in the schedule that made it. Falls back to the
 *  reader's own clock for a zone this browser does not know. */
export function formatInZone(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—';
  try {
    const wall = wallParts(ms, timeZone);
    return `${wall.year}-${pad2(wall.month)}-${pad2(wall.day)} ${pad2(wall.hour)}:${pad2(wall.minute)} (${timeZone})`;
  } catch {
    return formatDateTime(iso);
  }
}

/** The `datetime-local` value (`YYYY-MM-DDTHH:mm`) that shows `iso` in `timeZone`, or `''`. */
export function instantToZonedWallTime(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  try {
    const wall = wallParts(ms, timeZone);
    return `${wall.year}-${pad2(wall.month)}-${pad2(wall.day)}T${pad2(wall.hour)}:${pad2(wall.minute)}`;
  } catch {
    return '';
  }
}

/**
 * The instant (ISO 8601, UTC) a wall-clock time (`YYYY-MM-DDTHH:mm`, as a `datetime-local` field
 * gives it) is in `timeZone` — `null` when either cannot be read. A time a daylight-saving change
 * skips lands an hour on; one it repeats takes the first.
 */
export function zonedWallTimeToInstant(local: string, timeZone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number) as [number, number, number, number, number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  try {
    const offsetAt = (instant: number) => {
      const parts = wallParts(instant, timeZone);
      const asUtc = Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second,
      );
      return asUtc - Math.floor(instant / 1000) * 1000;
    };
    // The zone's offset at the wall time read as UTC is the right one unless a change lies
    // between the two; read it again at the result. A time the change skips reads back as another
    // wall time — then the offset before the change puts it an hour on.
    const first = wall - offsetAt(wall);
    const second = wall - offsetAt(first);
    const back = wallParts(second, timeZone);
    const same =
      back.year === y &&
      back.month === mo &&
      back.day === d &&
      back.hour === h &&
      back.minute === mi;
    return new Date(same ? second : first).toISOString();
  } catch {
    return null;
  }
}

// -------------------------------------------------------------------------------------------
// Schedule and action
// -------------------------------------------------------------------------------------------

/** The cron shortcuts the form offers, each a schedule a person would otherwise have to write. */
export const CRON_PRESETS = [
  { expression: '0 * * * *', zh: '每小时（整点）', en: 'Every hour (on the hour)' },
  { expression: '0 9 * * *', zh: '每天 09:00', en: 'Every day at 09:00' },
  { expression: '0 9 * * 1-5', zh: '每个工作日 09:00', en: 'Every weekday at 09:00' },
  { expression: '0 9 * * 1', zh: '每周一 09:00', en: 'Every Monday at 09:00' },
  { expression: '0 9 1 * *', zh: '每月 1 日 09:00', en: 'On the 1st of every month at 09:00' },
] as const;

const WEEKDAY_ZH = ['日', '一', '二', '三', '四', '五', '六', '日'];
const WEEKDAY_EN = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

/** A cron expression in words where it is one of the common shapes, else `null`. */
export function cronInWords(expression: string, t: Translate): string | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const number = (text: string, max: number) =>
    /^\d{1,2}$/.test(text) && Number(text) <= max ? Number(text) : null;
  const m = number(minute, 59);
  if (m === null || month !== '*') return null;
  if (hour === '*' && dayOfMonth === '*' && dayOfWeek === '*') {
    return t(`每小时第 ${m} 分`, `Every hour at minute ${m}`);
  }
  const h = number(hour, 23);
  if (h === null) return null;
  const time = `${pad2(h)}:${pad2(m)}`;
  if (dayOfMonth === '*' && dayOfWeek === '*') return t(`每天 ${time}`, `Every day at ${time}`);
  if (dayOfMonth === '*' && dayOfWeek === '1-5') {
    return t(`每个工作日 ${time}`, `Every weekday at ${time}`);
  }
  const weekday = number(dayOfWeek, 7);
  if (dayOfMonth === '*' && weekday !== null) {
    return t(`每周${WEEKDAY_ZH[weekday]} ${time}`, `Every ${WEEKDAY_EN[weekday]} at ${time}`);
  }
  const day = number(dayOfMonth, 31);
  if (day !== null && day >= 1 && dayOfWeek === '*') {
    return t(`每月 ${day} 日 ${time}`, `On day ${day} of every month at ${time}`);
  }
  return null;
}

/** When a Trigger runs, in a line: the cron in words (or as written), its zone and its end; or
 *  the one time it runs. */
export function scheduleText(schedule: TriggerSchedule, t: Translate): string {
  if (schedule.kind === 'once') {
    return t(
      `一次：${formatInZone(schedule.at, schedule.timezone)}`,
      `Once: ${formatInZone(schedule.at, schedule.timezone)}`,
    );
  }
  const words = cronInWords(schedule.expression, t);
  const when = words ?? t(`按 cron「${schedule.expression}」`, `cron “${schedule.expression}”`);
  const zone = t(`（${schedule.timezone}）`, ` (${schedule.timezone})`);
  const end =
    schedule.endsAt !== undefined
      ? t(
          `，到 ${formatInZone(schedule.endsAt, schedule.timezone)} 为止`,
          `, until ${formatInZone(schedule.endsAt, schedule.timezone)}`,
        )
      : '';
  return `${when}${zone}${end}`;
}

/** What each run starts, in a line. */
export function actionText(action: TriggerActionWire, t: Translate): string {
  if (action.kind === 'procedure') {
    return t(
      `按流程「${action.procedureName}」v${action.version} 建一个目标`,
      `A goal from the Procedure “${action.procedureName}” v${action.version}`,
    );
  }
  return t(
    `把一段话交给只读 Worker：${action.text}`,
    `A sentence for the read-only Worker: ${action.text}`,
  );
}

/** What each run starts its Procedure with, as 「site = east；days = 30」 — as a goal made from a
 *  Procedure says it (`planSourceParameters`), secret-named values masked though the kernel takes no
 *  credential here. Long ones lose their middle, unless it is to be read `whole`. `null` for a
 *  sentence, and when it gives none. */
export function startParametersText(
  action: TriggerActionWire,
  t: Translate,
  whole = false,
): string | null {
  if (action.kind !== 'procedure' || action.parameters === null) return null;
  const rows = parameterRows(redactSensitive(action.parameters) as Record<string, unknown>);
  if (rows.length === 0) return null;
  const text = rows.map((row) => planSourceParameterText(row, t)).join(t('；', '; '));
  return visibleText(whole ? text : clipMiddle(text, START_PARAMETERS_MAX));
}

const START_PARAMETERS_MAX = 160;

/** What each run may spend, in a line. */
export function budgetText(budget: GoalBudget, t: Translate): string {
  const minutes = Math.round(budget.maxWallClockSeconds / 60);
  return t(
    `${budget.maxTokens.toLocaleString()} token · ${budget.maxSteps} 次步骤尝试 · ${budget.maxRevisions} 次计划修订 · ${minutes} 分钟`,
    `${budget.maxTokens.toLocaleString()} tokens · ${budget.maxSteps} step attempts · ${budget.maxRevisions} plan revisions · ${minutes} minutes`,
  );
}

/** Whether its runs may only read and report, in a line. */
export function readOnlyText(readOnly: boolean, t: Translate): string {
  return readOnly
    ? t(
        '是：每次的步骤只能读取和汇报，执行类请求直接拒绝',
        'Yes: each run’s steps may only read and report; an execute request is refused',
      )
    : t('否：执行类请求照常走审批', 'No: an execute request goes through approval as usual');
}

/** What kind of thing it does, as a tag: 流程 or 一段话. */
export function actionKindLabel(kind: TriggerActionWire['kind'], t: Translate): string {
  return kind === 'procedure' ? t('流程', 'Procedure') : t('一段话', 'Sentence');
}

// -------------------------------------------------------------------------------------------
// What the reader may do
// -------------------------------------------------------------------------------------------

export interface TriggerViewer {
  /** `null` while the reader is not known yet: then nothing is offered. */
  readonly principalId: string | null;
  readonly isOwner: boolean;
}

/** Whether a workspace owner holds it: its creator can neither resume it nor run it now. */
export function triggerHeld(trigger: Pick<TriggerWire, 'status' | 'pausedByAuthority'>): boolean {
  return trigger.status === 'paused' && trigger.pausedByAuthority === 'owner';
}

export interface TriggerOperations {
  /** Run once now — its creator, on an active one or a paused one nobody holds. */
  readonly runNow: { readonly disabledReason: string | null } | null;
  /** Pause an active one — its creator, or an owner (`holds`: an owner's of someone else's). */
  readonly pause: { readonly holds: boolean } | null;
  /** Hold one already paused — an owner, on someone else's that nobody holds yet. */
  readonly hold: boolean;
  /** Resume a paused one — its creator, not while an owner holds it. */
  readonly resume: { readonly disabledReason: string | null } | null;
  /** Lift the hold — an owner. */
  readonly release: boolean;
  /** Change it — its creator, active or paused (held too). */
  readonly edit: boolean;
  /** Delete it — its creator, or an owner. */
  readonly delete: boolean;
}

/**
 * What the reader may do to this Trigger now, as the kernel rules (`capabilities.ts`, the trigger
 * rows): making it run or changing what it does is its creator's alone; stopping it is its
 * creator's or a workspace owner's, and an owner's pause of someone else's is a hold. A role that
 * may not call a capability at all is the caller's `can(…)` to check.
 */
export function triggerOperations(
  trigger: TriggerWire,
  viewer: TriggerViewer,
  t: Translate,
): TriggerOperations {
  const none: TriggerOperations = {
    runNow: null,
    pause: null,
    hold: false,
    resume: null,
    release: false,
    edit: false,
    delete: false,
  };
  if (viewer.principalId === null) return none;
  const creator = viewer.principalId === trigger.createdBy;
  const live = trigger.status === 'active' || trigger.status === 'paused';
  if (!live) return none;
  const held = triggerHeld(trigger);
  const heldReason = held
    ? t(
        '工作区所有者锁定了它，要等所有者解除锁定',
        'A workspace owner holds it; an owner has to lift the hold first',
      )
    : null;
  return {
    runNow: creator ? { disabledReason: heldReason } : null,
    pause:
      trigger.status === 'active' && (creator || viewer.isOwner)
        ? { holds: viewer.isOwner && !creator }
        : null,
    hold: trigger.status === 'paused' && !held && viewer.isOwner && !creator,
    resume: trigger.status === 'paused' && creator ? { disabledReason: heldReason } : null,
    release: held && viewer.isOwner,
    edit: creator,
    delete: creator || viewer.isOwner,
  };
}

/** What a refusal of a change to a Trigger means, in place of the generic copy (the kernel's own
 *  text stays under 技术细节). */
export function triggerErrors(t: Translate): ErrorOverrides {
  return {
    illegal_transition: t(
      '这个操作此刻不能执行，什么也没改。页面已经刷新，关掉这个框就能看到它现在的状态。',
      'This cannot be done right now, and nothing changed. The page has been refreshed; close this to see where it stands.',
    ),
    trigger_changed: t(
      '这个定时任务在你打开之后被改过了，什么也没保存。页面已经刷新，请在新的内容上再改一次。',
      'This scheduled task was changed after you opened it, so nothing was saved. The page has been refreshed; make your change again on what it is now.',
    ),
    triggers_disabled: t(
      '平台关闭了定时任务，现在不能让它生效或运行。要由平台管理员在「平台设置」里打开。',
      'Scheduled tasks are turned off for this platform, so it cannot be made active or run now. A platform administrator turns them on in Platform settings.',
    ),
    daily_cost_cap_unset: t(
      '工作区还没有设日成本上限，定时任务不能生效。需要工作区所有者先在「模型与配额」里设一个。',
      'The workspace has no daily cost cap, so a scheduled task cannot be active. A workspace owner sets one in Models & quotas first.',
    ),
    active_trigger_limit: t(
      '你生效中的定时任务已经到了平台允许每人的上限。先暂停或删除一个，再试。',
      'You already have as many active scheduled tasks as the platform allows each person. Pause or delete one, then try again.',
    ),
    no_read_only_worker: t(
      '工作区里还没有你能用的只读 Worker 来接这段话：要有一个已发布、不声明执行类能力、也没被你的智能体配置排除的 Worker。需要工作区所有者先装一个，比如能力包 ops-base 里带的那个。',
      'The workspace has no read-only Worker you may use to carry the sentence: one that is published, declares no execute-class capability and your agent profile does not exclude. A workspace owner installs one first; the ops-base pack brings one.',
    ),
    credentials_in_text: t(
      '名字、参数或这段话里有像凭据的写法（token、key、密码的值，或 Bearer、名称=值 这样的写法），已拒绝，什么也没保存。运行会通过门鉴权，这里不放凭据。',
      'The name, a parameter or the sentence looks like it carries a credential (a token, key or password value, or a Bearer or name=value form), so it was refused and nothing was saved. Runs authenticate through the gates; no credential belongs here.',
    ),
  };
}

// -------------------------------------------------------------------------------------------
// The kernel's problems, in the reader's words
// -------------------------------------------------------------------------------------------

const CRON_FIELD_ZH: Readonly<Record<string, string>> = {
  minute: '分钟',
  hour: '小时',
  'day of month': '日',
  month: '月',
  'day of week': '星期',
};
const CRON_FIELD = '(minute|hour|day of month|month|day of week)';

/** One `schedule…` problem (`details.problems`, `<place>: <why>`) in the reader's words where the
 *  kernel words it the same way each time; otherwise as the kernel wrote it. */
export function scheduleProblemText(problem: string, t: Translate): string {
  const split = /^([^:]+): (.*)$/.exec(problem);
  if (!split) return problem;
  const place = split[1] ?? '';
  const why = split[2] ?? '';
  if (place === 'schedule.timezone' && why.startsWith('not an IANA time zone name')) {
    return t(
      '时区要写 IANA 名称，比如 Asia/Shanghai、America/Los_Angeles 或 UTC，不能写 +08:00 这样的偏移',
      problem,
    );
  }
  if ((place === 'schedule.at' || place === 'schedule.endsAt') && why === 'this time has passed') {
    return place === 'schedule.at'
      ? t('运行时间已经过去了', problem)
      : t('结束时间已经过去了', problem);
  }
  if (place === 'schedule' && why === 'no time left to run') {
    return t('这个时间表已经没有可以运行的时间了', problem);
  }
  if (place !== 'schedule.expression') return problem;
  if (why === 'this expression matches no date (like 30 February)') {
    return t('这个表达式匹配不到任何日期（比如 2 月 30 日）', problem);
  }
  if (why === 'this expression matches no time before endsAt') {
    return t('在结束时间之前，这个表达式匹配不到任何时间', problem);
  }
  const interval =
    /^two of its times are (\d+) minutes apart; the shortest interval allowed is (\d+) minutes$/.exec(
      why,
    );
  if (interval) {
    return t(
      `有两次运行只隔 ${interval[1]} 分钟；平台允许的最短间隔是 ${interval[2]} 分钟`,
      problem,
    );
  }
  const count = /^a cron expression has five fields .*, this one has (\d+)$/.exec(why);
  if (count) {
    return t(`cron 表达式要有五段（分钟 小时 日 月 星期），这个有 ${count[1]} 段`, problem);
  }
  const notPart = new RegExp(`^${CRON_FIELD} field "([^"]*)" is not a value, range or step$`).exec(
    why,
  );
  if (notPart) {
    return t(
      `${CRON_FIELD_ZH[notPart[1] as string]}段的「${notPart[2]}」不是数值、范围或步长`,
      problem,
    );
  }
  const step = new RegExp(
    `^${CRON_FIELD} field "([^"]*)": the step must be a whole number from 1$`,
  ).exec(why);
  if (step) {
    return t(
      `${CRON_FIELD_ZH[step[1] as string]}段的「${step[2]}」：步长要是 1 以上的整数`,
      problem,
    );
  }
  const range = new RegExp(
    `^${CRON_FIELD} field "([^"]*)": (\\S+) is not a [a-z ]+ \\((\\d+)–(\\d+)\\)$`,
  ).exec(why);
  if (range) {
    return t(
      `${CRON_FIELD_ZH[range[1] as string]}段的「${range[2]}」：${range[3]} 超出范围（${range[4]}–${range[5]}）`,
      problem,
    );
  }
  const backwards = new RegExp(`^${CRON_FIELD} field "([^"]*)": the range runs backwards$`).exec(
    why,
  );
  if (backwards) {
    return t(
      `${CRON_FIELD_ZH[backwards[1] as string]}段的「${backwards[2]}」：范围前大后小`,
      problem,
    );
  }
  return problem;
}

/** Where a problem belongs in the form: the schedule, or the rest (parameters, budget, name). */
export function isScheduleProblem(problem: string): boolean {
  return /^schedule(?:[.:])/.test(problem);
}

// -------------------------------------------------------------------------------------------
// An entry agent's proposal (C-006 TR3c)
// -------------------------------------------------------------------------------------------

/** What a `system.trigger_proposal` message names: the Trigger and the revision proposed in it. */
export interface TriggerProposalRef {
  readonly triggerId: string;
  readonly revision: number;
  /** The revision's status when the message was written; `null` for one this console cannot read.
   *  The card reads the Trigger for what it is now. */
  readonly status: TriggerRevisionStatus | null;
}

/** The proposal a chat message carries, or `undefined` for any other message. */
export function triggerProposalFromMessage(message: ChatMessage): TriggerProposalRef | undefined {
  const content = message.content;
  if (!content || content.kind !== 'system.trigger_proposal') return undefined;
  const { triggerId, revision, status } = content;
  if (typeof triggerId !== 'string' || typeof revision !== 'number') return undefined;
  return {
    triggerId,
    revision,
    status:
      typeof status === 'string' &&
      (TRIGGER_REVISION_STATUS_VALUES as readonly string[]).includes(status)
        ? (status as TriggerRevisionStatus)
        : null,
  };
}

/** The revision a proposal is about, as `get_trigger` lists it. */
export function proposalRevision(
  trigger: TriggerDetailWire,
  revision: number,
): TriggerRevisionWire | undefined {
  return trigger.revisions.find((row) => row.revision === revision);
}

/** The revision in force a proposed change would replace — `undefined` for a new proposal. */
export function revisionInForce(trigger: TriggerDetailWire): TriggerRevisionWire | undefined {
  return trigger.revision === null ? undefined : proposalRevision(trigger, trigger.revision);
}

/** Whether `proposal` is the one waiting now: proposed, and the Trigger's pending revision. */
export function proposalWaiting(trigger: TriggerWire, proposal: TriggerRevisionWire): boolean {
  return proposal.status === 'proposed' && trigger.pendingRevision === proposal.revision;
}

/** Whether the reader may confirm or reject `proposal` now: it is waiting, and they are the person
 *  it was made for (I-T1: the creator alone; a workspace owner cannot decide it for them). */
export function mayDecideProposal(
  trigger: TriggerWire,
  proposal: TriggerRevisionWire,
  viewerId: string | null,
): boolean {
  return viewerId !== null && viewerId === trigger.createdBy && proposalWaiting(trigger, proposal);
}

/** What a revision holds that a proposal may change, each as the person reads it. */
export type ProposalField =
  | 'name'
  | 'action'
  | 'schedule'
  | 'readOnly'
  | 'budget'
  | 'pauseAfterFailures';

const PROPOSAL_FIELDS: readonly ProposalField[] = [
  'name',
  'action',
  'schedule',
  'readOnly',
  'budget',
  'pauseAfterFailures',
];

/** The same JSON value, whatever order its keys were written in. */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left).filter(
    (key) => (left as Record<string, unknown>)[key] !== undefined,
  );
  const rightKeys = Object.keys(right).filter(
    (key) => (right as Record<string, unknown>)[key] !== undefined,
  );
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) =>
    sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
  );
}

/** The fields `proposal` changes from `inForce`; every field for a new proposal (no `inForce`). */
export function proposalChanges(
  proposal: TriggerRevisionWire,
  inForce: TriggerRevisionWire | undefined,
): ReadonlySet<ProposalField> {
  if (inForce === undefined) return new Set(PROPOSAL_FIELDS);
  return new Set(PROPOSAL_FIELDS.filter((field) => !sameValue(proposal[field], inForce[field])));
}

/** A proposal's revision status, when it has been decided, in a sentence. */
export function proposalDecidedText(proposal: TriggerRevisionWire, t: Translate): string | null {
  const when = proposal.decidedAt !== null ? formatDateTime(proposal.decidedAt) : null;
  const at = (zh: string, en: string) =>
    when !== null ? t(`${zh}（${when}）`, `${en} (${when})`) : t(zh, en);
  switch (proposal.status) {
    case 'confirmed':
      return at('创建人已确认，这一版生效了', 'Its person confirmed it; this revision took effect');
    case 'rejected':
      return at('创建人拒绝了这份提议，什么也没改', 'Its person turned it down; nothing changed');
    case 'expired':
      return at(
        '这份提议作废了：过了期限没有确认，或创建人先改了、删了这个定时任务',
        'This proposal lapsed: it was not confirmed in time, or its person changed or deleted the scheduled task first',
      );
    default:
      return null;
  }
}
