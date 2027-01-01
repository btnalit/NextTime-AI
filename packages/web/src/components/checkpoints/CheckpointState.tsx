import {
  type ApprovalPlanStep,
  DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS,
  type GoalDetailWire,
  type ResumeGoalResultWire,
  type StepRunWire,
} from '@nexttime/shared';
import { useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { type GoalViewer, goalOperations } from '../../lib/goal-actions.js';
import { plannerWorkDropped } from '../../lib/goal-planner.js';
import { durationText, goalBudgetRows } from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import {
  approverPhrase,
  canBeAskedAgain,
  expiryText,
  planWaitText,
} from '../../lib/step-approvals.js';
import {
  type GoalOperationOutcome,
  goalOperationErrors,
  useOperationDone,
} from '../goals/GoalOperationsBar.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { CheckpointOutcome } from './CheckpointParts.js';

/**
 * components/checkpoints/CheckpointState (GO19a-2): where a goal's checkpoint stands, on its step —
 * who it waits for and until when, or what came of it and why not — and, for the goal's requester,
 * asking the same question again after it did not pass (`resume_goal` with `retrySteps`: the goal
 * goes on with it).
 */
export function CheckpointState({
  goal,
  run,
  planStep,
  viewer,
  http,
  onDone,
}: {
  readonly goal: GoalDetailWire | undefined;
  readonly run: StepRunWire;
  readonly planStep: ApprovalPlanStep | null;
  readonly viewer: GoalViewer | undefined;
  readonly http: CapabilityCaller;
  readonly onDone: ((outcome: GoalOperationOutcome) => void) | undefined;
}) {
  const t = useT();
  const { approval } = run;
  if (!approval) return null;
  const readerId = viewer?.principalId ?? null;
  return (
    <div className="stack-s text-small" data-testid="goal-step-checkpoint">
      {approval.attempt > 1 ? (
        <span className="text-3">
          {t(`第 ${approval.attempt} 次问`, `Asked ${approval.attempt} times`)}
        </span>
      ) : null}
      {approval.status === 'pending' ? (
        <span className="text-warn">
          {approval.mayDecide
            ? t(
                '等你决定，在上面的「检查点：等你决定」里回答。',
                'Yours to decide: answer it in the card above. ',
              )
            : t(
                `在等${approverPhrase(approval, readerId, t)}决定。`,
                `Waiting for ${approverPhrase(approval, readerId, t)} to decide. `,
              )}
          {t(
            `最晚 ${expiryText(approval.expiresAt, t)}。`,
            `Until ${expiryText(approval.expiresAt, t)}.`,
          )}
        </span>
      ) : (
        <CheckpointOutcome
          outcome={approval}
          readerId={readerId}
          testId="goal-step-checkpoint-outcome"
        />
      )}
      {goal && viewer && onDone && canBeAskedAgain(run) ? (
        <AskAgain
          goal={goal}
          run={run}
          planStep={planStep}
          viewer={viewer}
          http={http}
          onDone={onDone}
        />
      ) : null}
    </div>
  );
}

function AskAgain({
  goal,
  run,
  planStep,
  viewer,
  http,
  onDone,
}: {
  readonly goal: GoalDetailWire;
  readonly run: StepRunWire;
  readonly planStep: ApprovalPlanStep | null;
  readonly viewer: GoalViewer;
  readonly http: CapabilityCaller;
  readonly onDone: (outcome: GoalOperationOutcome) => void;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const operationDone = useOperationDone(onDone, goal);
  const [open, setOpen] = useState(false);
  const { resume, revise } = goalOperations(goal, viewer, t);
  const { approval } = run;
  // What stops 「继续」 stops this too, and its reason stands beside that button.
  if (!approval || !resume || resume.disabledReason !== null) return null;
  const wait = planWaitText(planStep ?? {}, t);
  const who = approverPhrase(approval, viewer.principalId, t);
  return can('resume_goal') !== false ? (
    <div className="row-wrap">
      <Confirm
        tier="medium"
        align="start"
        open={open}
        onOpenChange={setOpen}
        anchor={
          <Button
            variant="secondary"
            size="s"
            onClick={() => setOpen(true)}
            data-testid="checkpoint-ask-again"
          >
            {t('再问一次', 'Ask again')}
          </Button>
        }
        title={t('再问一次这个检查点', 'Ask this checkpoint again')}
        description={t(
          '目标马上继续，同一个问题重新发出，上一次的结果和理由会一起给决定的人看。',
          'The goal goes on at once and the same question is asked again, with last time’s result and reason shown to whoever decides.',
        )}
        impact={[
          t(`由${who}决定，最多等 ${wait}`, `To be decided by ${who}, within ${wait}`),
          ...shortOfTime(goal, planStep, t),
          ...(revise?.disabledReason === null
            ? [
                t(
                  '要换个问法、换人决定，或者跳过它，用「修订计划…」',
                  'To ask otherwise, ask someone else or go round it, use “Revise plan…”',
                ),
              ]
            : []),
          ...plannerWorkDropped(goal, t),
        ]}
        confirmLabel={t('再问一次', 'Ask again')}
        errorOverrides={goalOperationErrors(t)}
        onConfirm={() =>
          operationDone(
            http.call<ResumeGoalResultWire>('resume_goal', {
              goalRunId: goal.id,
              retrySteps: [run.stepKey],
            }),
            () =>
              t(
                `目标已继续，检查点「${run.stepKey}」会再问一次`,
                `Goal resumed; checkpoint “${run.stepKey}” is asked again`,
              ),
            undefined,
            { takesFocus: true, goesOn: () => true },
          )
        }
        testId="checkpoint-ask-again-confirm"
      />
    </div>
  ) : null;
}

/** Legacy 1241: that the goal has less of its wall-clock limit left than the checkpoint may wait —
 *  waiting counts as time, so the goal can stop before anyone answers. */
function shortOfTime(
  goal: GoalDetailWire,
  planStep: ApprovalPlanStep | null,
  t: Translate,
): readonly string[] {
  const clock = goalBudgetRows(goal, t).find((row) => row.key === 'wallClock');
  if (!clock) return [];
  const left = clock.max - clock.used;
  if (left >= (planStep?.timeoutSeconds ?? DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS)) return [];
  return [
    left <= 0
      ? t(
          '目标的用时已经用完，等人决定也算用时：不先放宽用时上限，目标会马上停下来',
          'The goal has no time left, and waiting counts as time: unless its limit is raised first, it stops at once',
        )
      : t(
          `目标的用时只剩 ${durationText(left, t)}，等人决定也算用时：到时还没人回答，目标会停下来`,
          `The goal has ${durationText(left, t)} left, and waiting counts as time: it stops if nobody has answered by then`,
        ),
  ];
}
