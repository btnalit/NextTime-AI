import {
  NOTIFICATION_KIND_VALUES,
  type NotificationWire,
  NotificationWireSchema,
  TRIGGER_PAUSE_REASON_VALUES,
  TRIGGER_RUN_FAILURE_VALUES,
  TRIGGER_RUN_SKIP_REASON_VALUES,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { ZH } from './format.js';
import type { Translate } from './i18n.js';
import {
  NOTIFICATION_SUBJECT_FILTERS,
  notificationHref,
  notificationKindsAbout,
  notificationLine,
  notificationSubjectFilterLabel,
  notificationSubjectLabel,
} from './notifications.js';

const EN: Translate = (_zh, en) => en;

const base = { id: 'n-1', createdAt: '2026-12-04T08:00:00.000Z', readAt: null } as const;

/** One of each kind, parsed by the wire schema so a fixture cannot drift from the contract. */
const SAMPLES: readonly NotificationWire[] = [
  {
    ...base,
    kind: 'action_request_pending',
    subject: { type: 'action_request', id: 'ar-1' },
    data: {},
  },
  {
    ...base,
    kind: 'action_request_decided',
    subject: { type: 'action_request', id: 'ar-2' },
    data: { status: 'rejected' },
  },
  {
    ...base,
    kind: 'task_failed',
    subject: { type: 'task', id: 'task-1' },
    data: { failureCategory: 'limit_reached' },
  },
  {
    ...base,
    kind: 'goal_completed',
    subject: { type: 'goal_run', id: 'goal-1' },
    data: { outcome: 'not_achieved' },
  },
  { ...base, kind: 'goal_failed', subject: { type: 'goal_run', id: 'goal-2' }, data: {} },
  {
    ...base,
    kind: 'goal_paused',
    subject: { type: 'goal_run', id: 'goal-3' },
    data: { pauseReason: 'budget_exhausted', held: false },
  },
  {
    ...base,
    kind: 'budget_warning',
    subject: { type: 'workspace', id: 'ws-1' },
    data: { budget: 'workspace_daily_cost', percent: 80 },
  },
  {
    ...base,
    kind: 'trigger_auto_paused',
    subject: { type: 'trigger', id: 'tr-1' },
    data: { pauseReason: 'consecutive_failures' },
  },
  {
    ...base,
    kind: 'trigger_run_skipped',
    subject: { type: 'trigger', id: 'tr-1' },
    data: { skipReason: 'overlap' },
  },
  {
    ...base,
    kind: 'trigger_run_failed',
    subject: { type: 'trigger', id: 'tr-1' },
    data: { failure: 'plan_refused' },
  },
  {
    ...base,
    kind: 'goal_awaiting_confirmation',
    subject: { type: 'goal_run', id: 'goal-4' },
    data: {},
  },
  {
    ...base,
    kind: 'task_no_progress',
    subject: { type: 'task', id: 'task-2' },
    data: { reason: 'no_progress', requester: true },
  },
  {
    ...base,
    kind: 'step_approval_pending',
    subject: { type: 'step_approval', id: 'cp-1' },
    data: {},
  },
  {
    ...base,
    kind: 'step_approval_decided',
    subject: { type: 'step_approval', id: 'cp-2' },
    data: { status: 'rejected' },
  },
].map((sample) => NotificationWireSchema.parse(sample));

function sample<K extends NotificationWire['kind']>(
  kind: K,
): Extract<NotificationWire, { kind: K }> {
  const found = SAMPLES.find((n) => n.kind === kind);
  if (!found) throw new Error(`no sample for ${kind}`);
  return found as Extract<NotificationWire, { kind: K }>;
}

describe('notificationLine', () => {
  it('covers every kind, in both languages, without the fallback', () => {
    expect(SAMPLES.map((n) => n.kind)).toEqual([...NOTIFICATION_KIND_VALUES]);
    for (const n of SAMPLES) {
      expect(notificationLine(n, ZH)).not.toBe('有一条新通知');
      expect(notificationLine(n, EN)).not.toBe('A new notification');
    }
  });

  it('says what happened to the reader’s own thing', () => {
    expect(notificationLine(sample('action_request_pending'), ZH)).toBe('有一个动作请求等你审批');
    expect(notificationLine(sample('action_request_decided'), ZH)).toBe('你发起的动作请求被拒绝了');
    expect(notificationLine(sample('task_failed'), ZH)).toBe(
      '你的任务失败了：超出时长或 token 预算',
    );
    expect(notificationLine(sample('goal_completed'), ZH)).toBe('你的目标结束了，没有达成');
    expect(notificationLine(sample('goal_paused'), ZH)).toBe('你的目标暂停了：预算用完');
    expect(notificationLine(sample('budget_warning'), ZH)).toBe('工作区当天的日成本上限已用 80%');
    expect(notificationLine(sample('trigger_auto_paused'), ZH)).toBe(
      '定时任务连续失败，平台已暂停它',
    );
    expect(notificationLine(sample('trigger_run_skipped'), ZH)).toBe(
      '定时任务这次没有运行：上一次还没结束',
    );
    expect(notificationLine(sample('trigger_run_failed'), ZH)).toBe(
      '定时任务这次没能发起：计划没有通过核对',
    );
    // A checkpoint passes or not; 「拒绝」 is an action's word.
    expect(notificationLine(sample('step_approval_decided'), ZH)).toBe(
      '你的目标有一个检查点没有通过：有人不同意继续',
    );
  });

  it('a goal an owner paused says only an owner lifts it', () => {
    const held = {
      ...sample('goal_paused'),
      data: { pauseReason: 'requested', held: true },
    } as const;
    // Legacy 1037: the goal page's word for it, 锁定.
    expect(notificationLine(held, ZH)).toBe('所有者锁定了你的目标，要由所有者解除锁定');
  });

  it('a goal that waits for its requester’s word asks them, and opens on the goal (legacy 1065)', () => {
    expect(notificationLine(sample('goal_awaiting_confirmation'), ZH)).toBe(
      '你的目标等你确认是否达成',
    );
    expect(notificationLine(sample('goal_awaiting_confirmation'), EN)).toBe(
      'Your goal waits for you to say whether it was achieved',
    );
  });

  it('a delegation that went round says why it was not carried on, to its requester and to an owner (legacy 967 W3-3c)', () => {
    const mine = sample('task_no_progress');
    expect(notificationLine(mine, ZH)).toBe(
      '你委派的任务接着做了几次都没有进展，平台不再自动接着做：和它接着做的那几个任务相比，没有新的门调用，也没有新观察到的事实',
    );
    expect(notificationLine(mine, EN)).toBe(
      'Your delegated task made no progress, so the platform did not carry it on: no gate call and no observed fact the tasks it carried on from had not made',
    );
    const owners = {
      ...mine,
      data: { reason: 'same_unfinished', requester: false },
    } as const;
    expect(notificationLine(owners, ZH)).toBe(
      '一个委派任务接着做了几次都没有进展，平台不再自动接着做：交回的未完成事项和上一个任务的一样',
    );
    expect(notificationLine(owners, EN)).toBe(
      'A delegated task made no progress, so the platform did not carry it on: it handed back the same unfinished items as the task before it',
    );
    expect(notificationHref(mine, () => true)).toBe('#/work/tasks/task-2');
    expect(notificationSubjectLabel(mine, ZH)).toBe('任务');
  });

  it('a goal achieved says so in one phrase (legacy 1038)', () => {
    const achieved = { ...sample('goal_completed'), data: { outcome: 'achieved' } } as const;
    expect(notificationLine(achieved, ZH)).toBe('你的目标已达成');
  });

  it('words every scheduled-task reason', () => {
    const paused = sample('trigger_auto_paused');
    const lines = new Set(
      TRIGGER_PAUSE_REASON_VALUES.map((pauseReason) =>
        notificationLine({ ...paused, data: { pauseReason } }, ZH),
      ),
    );
    expect(lines.size).toBe(TRIGGER_PAUSE_REASON_VALUES.length);
    const skipped = sample('trigger_run_skipped');
    const skips = new Set(
      TRIGGER_RUN_SKIP_REASON_VALUES.map((skipReason) =>
        notificationLine({ ...skipped, data: { skipReason } }, ZH),
      ),
    );
    expect(skips.size).toBe(TRIGGER_RUN_SKIP_REASON_VALUES.length);
    const failed = sample('trigger_run_failed');
    const failures = new Set(
      TRIGGER_RUN_FAILURE_VALUES.map((failure) =>
        notificationLine({ ...failed, data: { failure } }, ZH),
      ),
    );
    expect(failures.size).toBe(TRIGGER_RUN_FAILURE_VALUES.length);
  });
});

describe('notificationHref', () => {
  const opensAll = () => true;

  it('opens the page of what it is about', () => {
    expect(notificationHref(sample('action_request_decided'), opensAll)).toBe(
      '#/work/approvals/ar-2',
    );
    expect(notificationHref(sample('task_failed'), opensAll)).toBe('#/work/tasks/task-1');
    expect(notificationHref(sample('goal_failed'), opensAll)).toBe('#/work/goals/goal-2');
    expect(notificationHref(sample('budget_warning'), opensAll)).toBe('#/govern/models?tab=quotas');
    // GO19a-2: a checkpoint is named by its id alone; the address finds the page (`CheckpointLanding`).
    expect(notificationHref(sample('step_approval_pending'), opensAll)).toBe(
      '#/work/goals?checkpoint=cp-1',
    );
    expect(notificationHref(sample('step_approval_decided'), opensAll)).toBe(
      '#/work/goals?checkpoint=cp-2',
    );
  });

  it('a page the reader may not open is no link; one not known yet still is', () => {
    const notApprovals = (href: string) => (href.startsWith('#/work/approvals') ? false : null);
    expect(notificationHref(sample('action_request_decided'), notApprovals)).toBeNull();
    expect(notificationHref(sample('task_failed'), notApprovals)).toBe('#/work/tasks/task-1');
  });

  it('a scheduled task opens its own page, and says which one once its name is read (1035)', () => {
    const skipped = sample('trigger_run_skipped');
    expect(notificationHref(skipped, opensAll)).toBe(`#/work/triggers/${skipped.subject.id}`);
    expect(notificationHref(skipped, () => false)).toBeNull();
    expect(notificationSubjectLabel(skipped, ZH)).toBe('定时任务');
    expect(notificationSubjectLabel(skipped, ZH, '每日巡检')).toBe('定时任务「每日巡检」');
    expect(notificationSubjectLabel(skipped, EN, 'Daily check')).toBe(
      'Scheduled task “Daily check”',
    );
    // A name means nothing for any other subject.
    expect(notificationSubjectLabel(sample('task_failed'), ZH, '每日巡检')).toBe('任务');
  });
});

describe('notificationKindsAbout: what each filter of the notifications page asks for (C-036)', () => {
  it('each subject asks for the kinds about it, and every kind is under exactly one', () => {
    for (const subject of NOTIFICATION_SUBJECT_FILTERS) {
      expect(notificationKindsAbout(subject), subject).toEqual(
        SAMPLES.filter((n) => n.subject.type === subject).map((n) => n.kind),
      );
    }
    const all = NOTIFICATION_SUBJECT_FILTERS.flatMap((subject) => notificationKindsAbout(subject));
    expect([...all].sort()).toEqual([...NOTIFICATION_KIND_VALUES].sort());
  });

  it('names each filter in both languages', () => {
    expect(NOTIFICATION_SUBJECT_FILTERS.map((s) => notificationSubjectFilterLabel(s, ZH))).toEqual([
      '任务',
      '目标',
      '动作请求',
      '检查点',
      '定时任务',
      '工作区',
    ]);
    expect(NOTIFICATION_SUBJECT_FILTERS.map((s) => notificationSubjectFilterLabel(s, EN))).toEqual([
      'Tasks',
      'Goals',
      'Action requests',
      'Checkpoints',
      'Scheduled tasks',
      'Workspace',
    ]);
  });
});
