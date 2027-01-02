import type { TriggerDetailWire } from '@nexttime/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapability } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { formatTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import {
  type TriggerProposalRef,
  proposalDecidedText,
  proposalRevision,
  revisionInForce,
} from '../../lib/triggers.js';
import { Button } from '../kit/button.js';
import { InlineError } from '../kit/inline-error.js';
import { Notice } from '../kit/notice.js';
import { Skeleton } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { useSeenProcedures } from '../triggers/ProcedureRuns.js';
import type { TriggerOperationOutcome } from '../triggers/TriggerOperationsBar.js';
import {
  TriggerProposalActions,
  TriggerProposalSummary,
  proposalAwaits,
} from '../triggers/TriggerProposal.js';

export interface TriggerProposalCardProps {
  readonly http: CapabilityCaller;
  /** The chat's socket: the card follows its Trigger (`trigger.updated`) while it is open. */
  readonly pushes?: PushSource;
  readonly proposal: TriggerProposalRef;
  /** The reader's own principal, when known: only the person it was made for decides it. */
  readonly viewerId: string | null;
  readonly createdAt: string;
}

/**
 * components/chat/TriggerProposalCard (S11 TR3c, C-006; design §5.5): a scheduled task the entry
 * agent proposed in this conversation (`system.trigger_proposal`), as a card — what each run does,
 * when it runs and its next times, whether it may only read, each run's budget, and for a change
 * what it changes — read from `get_trigger`, never from the message, which names only the Trigger
 * and the revision. The person it was made for confirms or turns it down right here
 * (`TriggerProposalActions`, the same buttons as the scheduled task's page); anyone else reading
 * the conversation sees that it waits for them. Once decided, or lapsed, the card says so.
 *
 * Unreadable (`get_trigger` refused, or the Trigger gone): the card still says a scheduled task was
 * proposed here and why it cannot show it.
 */
export function TriggerProposalCard({
  http,
  pushes,
  proposal: ref,
  viewerId,
  createdAt,
}: TriggerProposalCardProps) {
  const t = useT();
  const can = useRoleCan(http);
  const canOpen = useCanOpen();
  const detail = useCapability<TriggerDetailWire>(
    http,
    'get_trigger',
    { triggerId: ref.triggerId },
    {
      enabled: can('get_trigger') === true,
      ...(pushes ? { pushes, reloadOn: ['triggerUpdated' as const] } : {}),
    },
  );
  const [done, setDone] = useState<TriggerOperationOutcome | null>(null);
  const doneRef = useRef<HTMLOutputElement>(null);
  const onDone = useCallback(
    (outcome: TriggerOperationOutcome) => {
      setDone(outcome);
      void detail.reload();
    },
    [detail.reload],
  );
  useEffect(() => {
    if (done !== null) doneRef.current?.focus();
  }, [done]);

  const trigger = detail.state.status === 'ready' ? detail.state.data : null;
  const proposal = trigger ? proposalRevision(trigger, ref.revision) : undefined;
  const status = proposal?.status ?? ref.status ?? 'proposed';
  const isChange = ref.revision > 1;
  // What a change replaces, while it waits; once decided, the revision as it was proposed.
  const inForce =
    trigger && proposal && isChange && proposal.status === 'proposed'
      ? revisionInForce(trigger)
      : undefined;
  const procedures = useSeenProcedures(
    http,
    [proposal, inForce].flatMap((revision) => (revision ? [revision.action] : [])),
  );
  const awaits = trigger && proposal ? proposalAwaits(trigger, proposal, viewerId) : null;
  const decided = proposal ? proposalDecidedText(proposal, t) : null;
  const pageHref = hrefs.trigger(ref.triggerId);

  return (
    <section
      className="action-card trigger-proposal-card"
      data-testid="trigger-proposal-card"
      data-trigger-id={ref.triggerId}
      data-revision={ref.revision}
      data-status={status}
      aria-label={t('定时任务提议', 'Scheduled task proposal')}
    >
      <header className="action-detail-header">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-3 text-small">
            {isChange
              ? t(
                  `定时任务改动提议 · 第 ${ref.revision} 版`,
                  `Proposed change to a scheduled task · revision ${ref.revision}`,
                )
              : t('定时任务提议', 'Scheduled task proposal')}{' '}
            · <time>{formatTime(createdAt)}</time>
          </span>
          <span className="action-detail-title" data-testid="trigger-proposal-name">
            {proposal
              ? proposal.name
              : detail.state.status === 'error'
                ? t(
                    '这里提议过一个定时任务，现在读不到它',
                    'A scheduled task was proposed here; it cannot be read now',
                  )
                : t('智能体提议了一个定时任务', 'The agent proposed a scheduled task')}
          </span>
        </div>
        <StatusChip machine="triggerRevision" status={status} size="s" />
      </header>

      {detail.state.status === 'loading' ? <Skeleton width="60%" /> : null}
      {trigger && proposal ? (
        <TriggerProposalSummary
          http={http}
          proposal={proposal}
          inForce={inForce}
          procedures={procedures}
          own={viewerId !== null && viewerId === trigger.createdBy}
          testId="trigger-proposal-card-summary"
        />
      ) : null}
      {detail.state.status === 'error' ? (
        <InlineError
          error={detail.state.error}
          testId="trigger-proposal-error"
          overrides={{
            not_found: t(
              '这个定时任务不在了，或你看不到它：除了工作区所有者和运维，每个人只能看到自己的定时任务。',
              'This scheduled task is gone, or you cannot see it: apart from workspace owners and operators, everyone sees only their own.',
            ),
          }}
        />
      ) : null}

      {awaits === 'viewer' ? (
        <p className="text-3 text-small" data-testid="trigger-proposal-awaits">
          {isChange
            ? t(
                '还没有生效：正在生效的版本照常运行。确认之前，请看一遍改了什么。',
                'Not in force yet: the revision in force keeps running. Before confirming, look over what it changes.',
              )
            : t(
                '还没有生效，也不会运行。确认之前，请看一遍它做什么、什么时候运行和每次的预算。',
                'Not active, and it does not run. Before confirming, look over what it does, when it runs and each run’s budget.',
              )}
        </p>
      ) : awaits === 'creator' ? (
        <p className="text-3 text-small" data-testid="trigger-proposal-awaits-creator">
          {t(
            '等它的创建人确认：只有提议所代表的那个人能确认或拒绝。',
            'Waiting for its person: only the person it was proposed for can confirm or turn it down.',
          )}
        </p>
      ) : decided !== null ? (
        <p className="text-3 text-small" data-testid="trigger-proposal-decided">
          {decided}
        </p>
      ) : null}

      {done !== null ? (
        <output
          ref={doneRef}
          tabIndex={-1}
          aria-live="polite"
          className="block"
          data-testid="trigger-proposal-done"
        >
          <Notice tone={done.kind === 'stale' ? 'warn' : 'info'}>
            {done.kind === 'done'
              ? done.message
              : t(
                  '它在你打开之后变了，卡片已经刷新，上面是它现在的样子。',
                  'It changed after you opened it; the card has been refreshed and shows it as it is now.',
                )}
          </Notice>
        </output>
      ) : null}

      <div className="action-detail-actions">
        {trigger && proposal ? (
          <TriggerProposalActions
            http={http}
            trigger={trigger}
            proposal={proposal}
            procedures={procedures}
            viewerId={viewerId}
            onDone={onDone}
            testIdPrefix="trigger-proposal-card"
          />
        ) : null}
        {canOpen(pageHref) !== false ? (
          <Button variant="ghost" size="s" asChild>
            <a href={pageHref} data-testid="trigger-proposal-open">
              {t('打开定时任务', 'Open scheduled task')}
            </a>
          </Button>
        ) : null}
      </div>
    </section>
  );
}
