import type { GoalDetailWire } from '@nexttime/shared';
import { useState } from 'react';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { checkpointsToDecide } from '../../lib/step-approvals.js';
import type { GoalOperationOutcome } from '../goals/GoalOperationsBar.js';
import { DashboardCard } from '../kit/section.js';
import { CheckpointCard } from './CheckpointCard.js';

/**
 * components/checkpoints/GoalCheckpointsSection (GO19a-2): the checkpoints of this goal the reader
 * may decide now, above the overview. Nothing for one who may not: the step itself says who it
 * waits for (`CheckpointState`). Once answered the card goes with the re-read goal, so what came of
 * it is said where the page says what its other operations did.
 */
export function GoalCheckpointsSection({
  goal,
  readerId,
  http,
  refreshKey,
  onDone,
}: {
  readonly goal: GoalDetailWire;
  readonly readerId: string | null;
  readonly http: CapabilityCaller;
  readonly refreshKey: unknown;
  readonly onDone: (outcome: GoalOperationOutcome) => void;
}) {
  const t = useT();
  // One being answered stays until its card has said what became of the answer, also when the goal
  // read again no longer has it waiting (someone else was quicker).
  const [answering, setAnswering] = useState<string | null>(null);
  const waiting = checkpointsToDecide(goal, answering);
  if (waiting.length === 0) return null;
  const paused = goal.status === 'paused';
  return (
    <>
      {waiting.map((approval) => (
        <DashboardCard
          key={approval.id}
          title={t('检查点：等你决定', 'Checkpoint: yours to decide')}
          data-testid="goal-checkpoint"
          data-step-key={approval.stepKey}
        >
          <CheckpointCard
            http={http}
            stepApprovalId={approval.id}
            readerId={readerId}
            goal={{ paused }}
            refreshKey={refreshKey}
            onAnswering={(open) =>
              setAnswering((held) => (open ? approval.id : held === approval.id ? null : held))
            }
            onDecided={(decided) =>
              onDone({
                kind: 'done',
                message:
                  decided.status !== 'approved'
                    ? t(
                        '你的回答已经记下：不同意，计划停在这里。',
                        'Your answer is recorded: you disagreed, and the plan stops here.',
                      )
                    : paused
                      ? t(
                          '你的回答已经记下：同意继续。目标还暂停着，点「继续」之后才往下走。',
                          'Your answer is recorded: you agreed. The goal is still paused and goes on once it is resumed.',
                        )
                      : t(
                          '你的回答已经记下：同意继续，后面的步骤可以开始了。',
                          'Your answer is recorded: you agreed, and the steps after it may start.',
                        ),
                takesFocus: true,
              })
            }
            onStale={() =>
              onDone({
                kind: 'stale',
                before: { status: goal.status, updatedAt: goal.updatedAt },
                message: t(
                  '这个检查点已经不在等决定了，你的回答没有保存。它的结果见下面的「步骤」。',
                  'That checkpoint no longer waits for a decision, so your answer was not saved. What became of it is under Steps below.',
                ),
              })
            }
          />
        </DashboardCard>
      ))}
    </>
  );
}
