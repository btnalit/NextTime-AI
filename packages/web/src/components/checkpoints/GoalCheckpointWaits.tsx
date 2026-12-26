import type { GoalDetailWire, StepApprovalDetailWire, StepApprovalWire } from '@nexttime/shared';
import { useCallback, useEffect, useRef } from 'react';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import {
  checkpointWaitText,
  checkpointsOfOthers,
  expiryText,
  nobodyDecidesText,
} from '../../lib/step-approvals.js';
import { Notice } from '../kit/notice.js';

export interface GoalCheckpointWaitsProps {
  readonly goal: GoalDetailWire;
  readonly readerId: string | null;
  readonly http: CapabilityCaller;
  /** Changes when a checkpoint may have moved (`GoalCheckpointsSection`). */
  readonly refreshKey: unknown;
}

/**
 * components/checkpoints/GoalCheckpointWaits (legacy 1234): at the top of a running goal, the
 * checkpoints it stands at that the reader may not decide — whom each waits for and until when, and
 * that nobody can decide it any more, which otherwise shows only once its time has run out. The ones
 * the reader may decide are `GoalCheckpointsSection`'s.
 */
export function GoalCheckpointWaits({
  goal,
  readerId,
  http,
  refreshKey,
}: GoalCheckpointWaitsProps) {
  const counts = useRoleCan(http)('get_step_approval') === true;
  if (goal.status !== 'running') return null;
  return checkpointsOfOthers(goal).map((approval) =>
    counts ? (
      <CountedWait
        key={approval.id}
        approval={approval}
        readerId={readerId}
        http={http}
        // Also with the goal: a right given or taken away is pushed to nobody.
        refreshKey={refreshKey}
        goal={goal}
      />
    ) : (
      <Wait key={approval.id} approval={approval} readerId={readerId} nobody={false} />
    ),
  );
}

/** One, with how many people may decide it now; until that is read, or when it cannot be, the rest
 *  stands without it. */
function CountedWait({
  approval,
  readerId,
  http,
  refreshKey,
  goal,
}: GoalCheckpointWaitsProps & { readonly approval: StepApprovalWire }) {
  const load = useCallback(
    () => http.call<StepApprovalDetailWire>('get_step_approval', { stepApprovalId: approval.id }),
    [http, approval.id],
  );
  const { state, reload } = useResource(load);
  const seen = useRef({ goal, refreshKey });
  useEffect(() => {
    if (seen.current.goal === goal && seen.current.refreshKey === refreshKey) return;
    seen.current = { goal, refreshKey };
    void reload();
  }, [goal, refreshKey, reload]);
  const nobody = state.status === 'ready' && state.data.deciderCount === 0;
  return <Wait approval={approval} readerId={readerId} nobody={nobody} />;
}

function Wait({
  approval,
  readerId,
  nobody,
}: {
  readonly approval: StepApprovalWire;
  readonly readerId: string | null;
  readonly nobody: boolean;
}) {
  const t = useT();
  const until = expiryText(approval.expiresAt, t);
  return (
    <Notice tone={nobody ? 'warn' : 'info'} testId="goal-checkpoint-waits">
      {checkpointWaitText(approval, readerId, t, approval.stepKey)}
      {t(`，最晚 ${until}。`, `, until ${until}.`)}
      {nobody ? (
        <>
          {t('', ' ')}
          {nobodyDecidesText(approval, readerId, t)}
        </>
      ) : null}
    </Notice>
  );
}
