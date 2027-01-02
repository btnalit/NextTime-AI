import type { ProcedureStep } from '@nexttime/shared';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import {
  procedureActionSentence,
  procedureActions,
  procedurePlanPlaces,
  procedureUnheldSteps,
  unheldStepsText,
} from '../../lib/procedure-template.js';
import { useGatekeeperNames } from '../approvals/useDirectoryNames.js';
import { Notice } from '../kit/notice.js';

/**
 * components/triggers/ProcedureRuns (GO19b): what each run of a scheduled task does by itself when the
 * Procedure it runs has actions or checkpoints. Nobody looks at the plan of each run before it
 * starts, so whoever makes or confirms the task is told once: every action with what it is called
 * with, that a person's approval is for the rules to ask for when the run gets there, the steps that
 * start whatever a checkpoint is answered, and that a run that waits keeps the next one from
 * starting. Nothing for a Procedure that only runs Workers.
 */
export function ProcedureRuns({
  http,
  steps,
  testId,
}: {
  readonly http: CapabilityCaller;
  /** As `parsedProcedureSteps` gives them. */
  readonly steps: readonly (ProcedureStep | null)[];
  readonly testId: string;
}) {
  const t = useT();
  const gateNames = useGatekeeperNames(http);
  const actions = procedureActions(steps);
  const checkpoints = steps.filter((step) => step?.kind === 'approval').length;
  if (actions.length === 0 && checkpoints === 0) return null;
  const unheld = procedureUnheldSteps(steps, procedurePlanPlaces(steps));
  return (
    <div className="stack-s" data-testid={testId}>
      {actions.length > 0 ? (
        <>
          <span className="text-small">
            {t(
              '每次运行都会由平台以你的名义执行这些动作，计划不再逐次让你确认；要不要人审批，按轮到它时门上的规则决定：',
              'In each run the platform takes these actions in your name, and you do not confirm the plan each time; the gate’s rules when its turn comes decide whether somebody has to approve it:',
            )}
          </span>
          <ul className="stack-s text-small" data-testid={`${testId}-actions`}>
            {actions.map(({ index, step }) => (
              <li key={index} className="wrap-anywhere">
                {procedureActionSentence(index, step, gateNames, t)}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {unheld.length > 0 ? (
        <Notice tone="warn" testId={`${testId}-unheld`}>
          <div className="stack-s">
            {unheld.map((found) => (
              <span key={found.checkpoint}>{unheldStepsText(found, t)}</span>
            ))}
          </div>
        </Notice>
      ) : null}
      <span className="text-small text-3" data-testid={`${testId}-waits`}>
        {checkpoints > 0
          ? t(
              `它有 ${checkpoints} 个检查点要等人回答。等人的时候这次运行没有结束，下一次到点会跳过。`,
              `${checkpoints} ${checkpoints === 1 ? 'checkpoint waits' : 'checkpoints wait'} for a person’s answer. While it waits the run has not ended, so its next time is skipped.`,
            )
          : t(
              '有动作要等人审批时，这次运行没有结束，下一次到点会跳过。',
              'While an action waits for approval the run has not ended, so its next time is skipped.',
            )}
      </span>
    </div>
  );
}
