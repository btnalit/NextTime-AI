import type { FromGoalStepWire } from '@nexttime/shared';
import { formatDateTime } from './format.js';
import type { ActionRequestOriginFields } from './governance.js';
import type { Translate } from './i18n.js';

/**
 * lib/planned-action (GO19b): what the person deciding an operation step's action is told of the
 * plan it is in — who confirmed it and when, or that nobody did — and which of its parameters that
 * plan could not show.
 */
export type PlannedAction = NonNullable<FromGoalStepWire['planned']>;

/** One sentence on the plan; `null` for a request that is no operation step's. */
export function plannedActionText(
  { fromGoalStep, fromTrigger }: ActionRequestOriginFields,
  /** The reader is the person the goal runs for. */
  own: boolean,
  t: Translate,
): string | null {
  const planned = fromGoalStep?.planned;
  if (!planned) return null;
  if (planned.confirmedAt !== null) {
    const at = formatDateTime(planned.confirmedAt);
    return t(
      `${own ? '你' : '请求人'}在 ${at} 确认过含这一步的计划；确认计划不等于批准这个动作。`,
      `${own ? 'You' : 'The requester'} confirmed the plan with this step on ${at}; that did not approve this action.`,
    );
  }
  return fromTrigger
    ? t(
        '这一步来自定时任务的一次运行，这次的计划没有人确认过。',
        'This step is from a scheduled task’s run; nobody confirmed the plan of this run.',
      )
    : t(
        `这一步来自平台替${own ? '你' : '请求人'}采用的修订，这一版计划没有人确认过。`,
        `This step is from a revision the platform adopted for ${own ? 'you' : 'the requester'}; nobody confirmed that version of the plan.`,
      );
}

/** Said at each parameter whose value an earlier step reported. */
export function settledSinceText({ confirmedAt }: PlannedAction, t: Translate): string {
  return confirmedAt === null
    ? t('取自前面步骤的结果', 'From what an earlier step reported')
    : t(
        '取自前面步骤的结果，确认计划时还没有这个值',
        'From what an earlier step reported; not known when the plan was confirmed',
      );
}
