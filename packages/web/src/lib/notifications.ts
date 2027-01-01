import {
  NOTIFICATION_KIND_SUBJECT_TYPE,
  NOTIFICATION_KIND_VALUES,
  type NotificationKind,
  type NotificationWire,
  type TaskFailureCategory,
  type TaskNoProgressReason,
  type TriggerPauseReason,
  type TriggerRunFailure,
  type TriggerRunSkipReason,
} from '@nexttime/shared';
import { goalPauseReasonLabel } from './goals.js';
import type { Translate } from './i18n.js';
import { actionRequestHref } from './my-requests.js';
import { hrefs } from './router.js';

/**
 * lib/notifications (CB7, C-007): one of the reader's notifications in words, and where it opens.
 *
 * A notification carries no text of its own (I-NT3: `kind`, a subject id and a few closed values),
 * so every line here is the console's own wording of `kind` and `data`. Each line says what
 * happened to something of the reader's — their action request, their task, their goal, their
 * scheduled task — or to the workspace whose budget they own; the subject page says the rest.
 */

/** How many the bell reads; the newest first. */
export const NOTIFICATIONS_SHOWN = 20;

/** What a notification is about, for its mark in the list. */
export type NotificationSubjectKind = NotificationWire['subject']['type'];

/** 通知 page's 按对象筛选, in the order the UX seat set (#1713). */
export const NOTIFICATION_SUBJECT_FILTERS: readonly NotificationSubjectKind[] = [
  'task',
  'goal_run',
  'action_request',
  'step_approval',
  'trigger',
  'workspace',
];

/** The kinds about one subject, for `list_notifications`'s `kind` filter (the kernel filters by
 *  kind; each kind has one subject type, `NOTIFICATION_KIND_SUBJECT_TYPE`). */
export function notificationKindsAbout(subject: NotificationSubjectKind): NotificationKind[] {
  return NOTIFICATION_KIND_VALUES.filter(
    (kind) => NOTIFICATION_KIND_SUBJECT_TYPE[kind] === subject,
  );
}

/** The filter's name for a subject. The workspace's are its budget warnings: the filter says
 *  工作区, the row says where it opens (模型与配额). */
export function notificationSubjectFilterLabel(
  subject: NotificationSubjectKind,
  t: Translate,
): string {
  switch (subject) {
    case 'task':
      return t('任务', 'Tasks');
    case 'goal_run':
      return t('目标', 'Goals');
    case 'action_request':
      return t('动作请求', 'Action requests');
    case 'step_approval':
      return t('检查点', 'Checkpoints');
    case 'trigger':
      return t('定时任务', 'Scheduled tasks');
    case 'workspace':
      return t('工作区', 'Workspace');
  }
}

// Shorter than `taskFailureCategoryLabel` (a Skill's failure groups explain `platform` in full):
// one line in a popover says which kind of failure, the Task page says the rest.
const TASK_FAILURE: Readonly<Record<TaskFailureCategory, readonly [string, string]>> = {
  no_result: ['没有交回结果', 'no result handed back'],
  worker_error: ['Worker 运行出错', 'the Worker’s run failed'],
  limit_reached: ['超出时长或 token 预算', 'ran past its duration or token budget'],
  platform: ['平台原因', 'a platform-side reason'],
  other: ['其他原因', 'another reason'],
};

// Legacy 967 stage 3 (W3-3c): why a delegation's chain went round — the same two the task's audit
// (任务未续作) names.
const TASK_NO_PROGRESS: Readonly<Record<TaskNoProgressReason, readonly [string, string]>> = {
  same_unfinished: [
    '交回的未完成事项和上一个任务的一样',
    'it handed back the same unfinished items as the task before it',
  ],
  no_progress: [
    '和它接着做的那几个任务相比，没有新的门调用，也没有新观察到的事实',
    'no gate call and no observed fact the tasks it carried on from had not made',
  ],
};

// Every pause the platform makes notifies the creator; `requested` (a person's own pause) never
// does (`TriggerAutoPausedNotificationWireSchema`), so its line is only a fallback.
const TRIGGER_PAUSED: Readonly<Record<TriggerPauseReason, readonly [string, string]>> = {
  requested: ['定时任务已暂停', 'A scheduled task was paused'],
  consecutive_failures: [
    '定时任务连续失败，平台已暂停它',
    'A scheduled task failed too many times in a row; the platform paused it',
  ],
  owner_authority_lost: [
    '你已不能运行这个定时任务，平台已暂停它',
    'You can no longer run a scheduled task; the platform paused it',
  ],
  procedure_unpublished: [
    '定时任务用的版本已下架，平台已暂停它',
    'The version a scheduled task uses was withdrawn; the platform paused it',
  ],
  platform_hold: [
    '平台关闭了定时任务，它已暂停',
    'The platform turned scheduled tasks off; it is paused',
  ],
};

const TRIGGER_SKIPPED: Readonly<Record<TriggerRunSkipReason, readonly [string, string]>> = {
  paused: ['它已暂停', 'it is paused'],
  owner_ineligible: ['你现在不能运行它', 'you cannot run it now'],
  target_unpublished: ['它用的版本已下架', 'the version it uses was withdrawn'],
  overlap: ['上一次还没结束', 'its last run has not finished'],
  daily_cap_unset: ['工作区没有设日成本上限', 'the workspace has no daily cost cap'],
  budget: ['工作区当天的花费已到日成本上限', 'the workspace reached its daily cost cap'],
  agents_paused: ['你的智能体被评测封存暂停了', 'your agents are paused by an evaluation hold'],
  missed: ['错过了这个时间', 'that time was missed'],
};

const TRIGGER_FAILED: Readonly<Record<TriggerRunFailure, readonly [string, string]>> = {
  plan_refused: ['计划没有通过核对', 'its plan was refused'],
  operation_changed: [
    '流程里的一个操作在流程发布后改过，要给流程发布新版本，再让定时任务改用它',
    'an operation its Procedure calls changed after the Procedure was published; publish a new version of the Procedure, then change the scheduled task to use it',
  ],
  internal_error: ['平台内部出错', 'the platform hit an internal error'],
};

function pick(pair: readonly [string, string], t: Translate): string {
  return t(pair[0], pair[1]);
}

/** One line for the notification — what happened, in the reader's words. */
export function notificationLine(notification: NotificationWire, t: Translate): string {
  switch (notification.kind) {
    case 'action_request_pending':
      return t('有一个动作请求等你审批', 'An action request is waiting for your approval');
    case 'action_request_decided':
      switch (notification.data.status) {
        case 'approved':
          return t('你发起的动作请求已批准', 'Your action request was approved');
        case 'rejected':
          return t('你发起的动作请求被拒绝了', 'Your action request was rejected');
        case 'expired':
          return t('你发起的动作请求没人处理，已过期', 'Your action request expired undecided');
      }
      break;
    case 'task_failed': {
      const reason = pick(TASK_FAILURE[notification.data.failureCategory], t);
      return t(`你的任务失败了：${reason}`, `Your task failed: ${reason}`);
    }
    case 'task_no_progress': {
      // The requester asked for the work; an owner hears of it because it spends the workspace's
      // budget.
      const reason = pick(TASK_NO_PROGRESS[notification.data.reason], t);
      return notification.data.requester
        ? t(
            `你委派的任务接着做了几次都没有进展，平台不再自动接着做：${reason}`,
            `Your delegated task made no progress, so the platform did not carry it on: ${reason}`,
          )
        : t(
            `一个委派任务接着做了几次都没有进展，平台不再自动接着做：${reason}`,
            `A delegated task made no progress, so the platform did not carry it on: ${reason}`,
          );
    }
    case 'goal_completed':
      return notification.data.outcome === 'achieved'
        ? t('你的目标已达成', 'Your goal was achieved')
        : t('你的目标结束了，没有达成', 'Your goal finished without being achieved');
    case 'goal_failed':
      return t('你的目标失败了', 'Your goal failed');
    case 'goal_awaiting_confirmation':
      // Legacy 1065: the platform's checks passed (or there are none); the requester's word is left.
      return t(
        '你的目标等你确认是否达成',
        'Your goal waits for you to say whether it was achieved',
      );
    case 'goal_paused': {
      if (notification.data.held) {
        return t(
          '所有者锁定了你的目标，要由所有者解除锁定',
          'A workspace owner put a hold on your goal; only an owner can lift it',
        );
      }
      const reason = goalPauseReasonLabel(notification.data.pauseReason, t);
      return t(`你的目标暂停了：${reason}`, `Your goal paused: ${reason}`);
    }
    case 'budget_warning': {
      const { budget, percent } = notification.data;
      const shown = Math.round(percent);
      return budget === 'workspace_daily_cost'
        ? t(
            `工作区当天的日成本上限已用 ${shown}%`,
            `The workspace has used ${shown}% of that day’s cost cap`,
          )
        : t(
            `工作区当天的 token 预算已用 ${shown}%`,
            `The workspace has used ${shown}% of that day’s token budget`,
          );
    }
    case 'trigger_auto_paused':
      return pick(TRIGGER_PAUSED[notification.data.pauseReason], t);
    case 'trigger_run_skipped': {
      const reason = pick(TRIGGER_SKIPPED[notification.data.skipReason], t);
      return t(`定时任务这次没有运行：${reason}`, `A scheduled run did not start: ${reason}`);
    }
    case 'trigger_run_failed': {
      const reason = pick(TRIGGER_FAILED[notification.data.failure], t);
      return t(`定时任务这次没能发起：${reason}`, `A scheduled run could not start: ${reason}`);
    }
    // GO19a: a checkpoint of a goal. It lets a plan go on, never an action: neither 「批准」 nor 「拒绝」
    // is said here.
    case 'step_approval_pending':
      return t('有一个检查点等你决定', 'A checkpoint is waiting for your decision');
    case 'step_approval_decided':
      switch (notification.data.status) {
        case 'approved':
          return t('你的目标通过了一个检查点', 'Your goal passed a checkpoint');
        case 'rejected':
          return t(
            '你的目标有一个检查点没有通过：有人不同意继续',
            'A checkpoint of your goal did not pass: someone disagreed with going on',
          );
        case 'expired':
          return t(
            '你的目标有一个检查点没人决定，已过期',
            'A checkpoint of your goal expired undecided',
          );
      }
      break;
  }
  return t('有一条新通知', 'A new notification');
}

/**
 * What kind of thing it is about, in a word or two (the row's second line) — and, for a scheduled
 * task, which one (legacy 1035): its name as the console reads it now (`get_trigger`, by the
 * notification's subject id; a notification carries no text of its own, I-NT3), when known.
 */
export function notificationSubjectLabel(
  notification: NotificationWire,
  t: Translate,
  subjectName: string | null = null,
): string {
  switch (notification.subject.type) {
    case 'action_request':
      return t('动作请求', 'Action request');
    case 'step_approval':
      return t('检查点', 'Checkpoint');
    case 'task':
      return t('任务', 'Task');
    case 'goal_run':
      return t('目标', 'Goal');
    case 'workspace':
      return t('模型与配额', 'Models & quotas');
    case 'trigger':
      return subjectName !== null
        ? t(`定时任务「${subjectName}」`, `Scheduled task “${subjectName}”`)
        : t('定时任务', 'Scheduled task');
  }
}

/**
 * Where the notification opens: the page of what it is about, when the reader may open it
 * (`canOpen`, `hooks/useCanOpen` — the route table). `null` where they may not.
 */
export function notificationHref(
  notification: NotificationWire,
  canOpen: (href: string) => boolean | null,
): string | null {
  // C-017: a member reads of their own request where they follow it.
  if (notification.subject.type === 'action_request') {
    return actionRequestHref(notification.subject.id, canOpen);
  }
  const href = subjectHref(notification.subject);
  return href !== null && canOpen(href) !== false ? href : null;
}

function subjectHref(
  subject: Exclude<NotificationWire['subject'], { readonly type: 'action_request' }>,
): string | null {
  switch (subject.type) {
    case 'step_approval':
      return hrefs.checkpoint(subject.id);
    case 'task':
      return hrefs.task(subject.id);
    case 'goal_run':
      return hrefs.goal(subject.id);
    case 'workspace':
      // The one workspace notification is the daily-cost warning: 配额 holds the limit and the spend.
      return hrefs.modelsTab('quotas');
    case 'trigger':
      return hrefs.trigger(subject.id);
  }
}
