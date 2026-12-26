import type { StepApprovalDetailWire } from '@nexttime/shared';
import { useCallback, useEffect } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { describeError } from '../../lib/errors.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { PageHeader } from '../kit/page-header.js';
import { SkeletonRows } from '../kit/skeleton.js';

/**
 * components/checkpoints/CheckpointLanding (GO19a-2): where a notification about a checkpoint opens
 * (`hrefs.checkpoint`). A notification names the checkpoint and nothing else, and where it is read
 * depends on the reader: whoever asked for the goal — or may not open 审批中心 — on the goal, one
 * who only answers in 审批中心. The address is replaced, so going back skips it. One the reader may
 * no longer see (their right to decide was withdrawn) says so.
 */
export function CheckpointLanding({ http, stepApprovalId }: CheckpointLandingProps) {
  const t = useT();
  const reads = useRoleCan(http)('get_step_approval');
  return (
    <div className="page">
      <PageHeader breadcrumb={breadcrumbFor('goals', t)} title={t('检查点', 'Checkpoint')} />
      {reads === true ? (
        <Opening http={http} stepApprovalId={stepApprovalId} />
      ) : reads === null ? (
        <SkeletonRows count={3} label={t('正在打开检查点…', 'Opening the checkpoint…')} />
      ) : (
        <NotForYou />
      )}
    </div>
  );
}

interface CheckpointLandingProps {
  readonly http: CapabilityCaller;
  readonly stepApprovalId: string;
}

function NotForYou() {
  const t = useT();
  return (
    <EmptyState
      title={t('打不开这个检查点', 'This checkpoint cannot be opened')}
      body={t(
        '它不存在，或者你现在看不到它：检查点只给目标的请求人、工作区所有者，和能决定它的人看。',
        'It does not exist, or you may not see it now: a checkpoint shows to the goal’s requester, the workspace owner and whoever may decide it.',
      )}
      action={
        <Button variant="secondary" asChild>
          <a href={hrefs.today()}>{t('回到今天', 'Back to Today')}</a>
        </Button>
      }
      testId="checkpoint-not-found"
    />
  );
}

function Opening({ http, stepApprovalId }: CheckpointLandingProps) {
  const t = useT();
  const canOpen = useCanOpen(http);
  const { principalId } = useWorkspaceIdentity(http);
  const load = useCallback(
    () => http.call<StepApprovalDetailWire>('get_step_approval', { stepApprovalId }),
    [http, stepApprovalId],
  );
  const { state, reload } = useResource(load);
  const centerOpens = canOpen(hrefs.approvalsTab('checkpoints', stepApprovalId));
  const card = state.status === 'ready' ? state.data : null;
  const own = card !== null && card.requester.id === principalId;
  useEffect(() => {
    // Not before the reader and their role are known: either would send them to the wrong place.
    if (card === null || principalId === null || centerOpens === null) return;
    if (card.goalRunId !== null && (own || !centerOpens)) {
      window.location.replace(hrefs.goal(card.goalRunId));
    } else if (centerOpens) {
      window.location.replace(hrefs.approvalsTab('checkpoints', stepApprovalId));
    }
  }, [card, own, principalId, centerOpens, stepApprovalId]);
  if (
    (state.status === 'error' && describeError(state.error).code === 'not_found') ||
    (card !== null && card.goalRunId === null && centerOpens === false)
  ) {
    return <NotForYou />;
  }
  return state.status === 'error' ? (
    <ErrorBanner
      error={state.error}
      title={t('读不到这个检查点', 'Could not read this checkpoint')}
      onRetry={() => void reload()}
    />
  ) : (
    <SkeletonRows count={3} label={t('正在打开检查点…', 'Opening the checkpoint…')} />
  );
}
