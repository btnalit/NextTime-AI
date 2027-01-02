import type {
  TriggerActionWire,
  TriggerRevisionWire,
  TriggerSchedulePreviewWire,
  TriggerWire,
} from '@nexttime/shared';
import { type ReactNode, useCallback, useState } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime } from '../../lib/format.js';
import { HttpError } from '../../lib/http-client.js';
import { useT } from '../../lib/i18n.js';
import {
  type ProposalField,
  actionText,
  budgetText,
  formatInZone,
  mayDecideProposal,
  pausedRunText,
  proposalChanges,
  proposalWaiting,
  readOnlyText,
  scheduleProblemText,
  scheduleText,
  triggerErrors,
} from '../../lib/triggers.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { RefChip } from '../kit/ref-chip.js';
import { EachRun, type SeenProcedures, runsImpact } from './ProcedureRuns.js';
import type { TriggerOperationOutcome } from './TriggerOperationsBar.js';

/** How many next times a proposal shows. */
const PROPOSAL_PREVIEW_COUNT = 3;

export interface TriggerProposalSummaryProps {
  readonly http: CapabilityCaller;
  /** The proposed revision (`get_trigger`'s `revisions`). */
  readonly proposal: TriggerRevisionWire;
  /** The revision in force it would replace; absent for a new proposal. */
  readonly inForce: TriggerRevisionWire | undefined;
  /** What the page or card read of the Procedures both run, shared with its confirm. */
  readonly procedures: SeenProcedures;
  /** Whether the reader is the person it was made for. */
  readonly own: boolean;
  /** Only the rows a change changes, and none for a new proposal (the Trigger's page, whose
   *  overview already shows the rest); the next times and the deadline either way. */
  readonly onlyChanges?: boolean;
  readonly testId?: string;
}

/**
 * components/triggers/TriggerProposal (S11 TR3c, C-006; design §5.5 "对话里出现一张卡片：做什么、什么
 * 时候（下几次运行的时刻由内核算出）、只读还是按流程、每次的预算。人在卡片上或定时任务页确认或拒绝"):
 * what an entry agent proposed for its person, and the person's confirm and reject — shared by the
 * card in the conversation it was proposed in (`chat/TriggerProposalCard`) and the scheduled task's
 * own page (`TriggerDetailPage`).
 *
 * `TriggerProposalSummary` reads the proposal from `get_trigger`'s revisions, never from the chat
 * message (which carries only ids, so nothing the agent wrote is copied into the conversation). A
 * change to a Trigger in force marks what it changes and shows the value it would replace; while
 * it waits, its next times are the kernel's (`preview_trigger_schedule`), in its own zone.
 */
export function TriggerProposalSummary({
  http,
  proposal,
  inForce,
  procedures,
  own,
  onlyChanges = false,
  testId = 'trigger-proposal-summary',
}: TriggerProposalSummaryProps) {
  const t = useT();
  const changes = proposalChanges(proposal, inForce);
  const isChange = inForce !== undefined;
  const waiting = proposal.status === 'proposed';
  const row = (
    field: ProposalField,
    label: string,
    value: (revision: TriggerRevisionWire) => ReactNode,
  ): KeyValueItem | null => {
    const changed = changes.has(field);
    // On the Trigger's page a new proposal's definition is its overview; a change shows its own.
    if (onlyChanges && (!isChange || !changed)) return null;
    return {
      key: field,
      label,
      value: (
        <span className="stack-s" data-testid={`${testId}-${field}`} data-changed={changed}>
          <span>
            {value(proposal)}
            {isChange && changed ? (
              <span className="text-small text-warn">{t('（改动）', ' (changed)')}</span>
            ) : null}
          </span>
          {isChange && changed && inForce !== undefined ? (
            <span className="text-small text-3" data-testid={`${testId}-${field}-now`}>
              {t('现在：', 'Now: ')}
              {value(inForce)}
            </span>
          ) : null}
        </span>
      ),
    };
  };
  const items = [
    row('name', t('名称', 'Name'), (revision) => revision.name),
    row('action', t('每次运行', 'Each run'), (revision) => (
      <ProposalAction
        http={http}
        revision={revision}
        procedures={procedures}
        own={own}
        // Of the proposal alone: the revision in force is not the reader's to turn down.
        advice={own && waiting && revision === proposal}
        onlyStart={revision !== proposal && sameProcedureVersion(revision.action, proposal.action)}
      />
    )),
    row('schedule', t('时间表', 'Schedule'), (revision) => scheduleText(revision.schedule, t)),
    row('readOnly', t('只读', 'Read-only'), (revision) => readOnlyText(revision.readOnly, t)),
    row('budget', t('每次预算', 'Budget of each run'), (revision) =>
      budgetText(revision.budget, t),
    ),
    row('pauseAfterFailures', t('连续失败', 'Failures in a row'), (revision) =>
      t(
        `连续 ${revision.pauseAfterFailures} 次后平台暂停它`,
        `the platform pauses it after ${revision.pauseAfterFailures}`,
      ),
    ),
  ].filter((item): item is KeyValueItem => item !== null);
  if (waiting && (!isChange || changes.has('schedule'))) {
    items.push({
      key: 'next',
      label: t('接下来几次', 'Next times'),
      value: <ProposalNextTimes http={http} proposal={proposal} testId={`${testId}-next`} />,
    });
  }
  if (waiting && proposal.expiresAt !== null) {
    items.push({
      key: 'expires',
      label: t('确认期限', 'Confirm by'),
      value: (
        <span data-testid={`${testId}-expires`}>
          {t(
            `${formatDateTime(proposal.expiresAt)} 前不确认就作废`,
            `It lapses unless confirmed by ${formatDateTime(proposal.expiresAt)}`,
          )}
        </span>
      ),
    });
  }
  if (items.length === 0) {
    return (
      <p className="text-3" data-testid={testId}>
        {t('这份提议和正在生效的版本一样。', 'This proposal is the same as the revision in force.')}
      </p>
    );
  }
  // Its values are sentences: on a narrow screen each has the whole width, under its label.
  return <KeyValue items={items} testId={testId} className="definition-list-stack" />;
}

/** Whether both run the same version of the same Procedure: then they differ in what it starts with. */
function sameProcedureVersion(a: TriggerActionWire, b: TriggerActionWire): boolean {
  return (
    a.kind === 'procedure' &&
    b.kind === 'procedure' &&
    a.procedureId === b.procedureId &&
    a.version === b.version
  );
}

function ProposalAction({
  http,
  revision,
  procedures,
  own,
  advice,
  onlyStart,
}: {
  readonly http: CapabilityCaller;
  readonly revision: TriggerRevisionWire;
  readonly procedures: SeenProcedures;
  readonly own: boolean;
  readonly advice: boolean;
  readonly onlyStart: boolean;
}) {
  const t = useT();
  const { action } = revision;
  if (action.kind !== 'prompt') {
    return (
      <EachRun
        http={http}
        action={action}
        seen={procedures.of(action)}
        own={own}
        advice={advice}
        onlyStart={onlyStart}
        testId="trigger-proposal-action"
      />
    );
  }
  return (
    <span className="stack-s">
      <span>{actionText(action, t)}</span>
      <span className="row-wrap text-small text-3">
        {action.workerDefinitionId !== null ? (
          <RefChip kind="workerDefinition" id={action.workerDefinitionId} http={http} size="s" />
        ) : null}
        {t(
          '由工作区的只读 Worker 来做，不是你的智能体：只能读和报告',
          'Carried by the workspace’s read-only Worker, not your agent: it can only read and report',
        )}
      </span>
    </span>
  );
}

function ProposalNextTimes({
  http,
  proposal,
  testId,
}: {
  readonly http: CapabilityCaller;
  readonly proposal: TriggerRevisionWire;
  readonly testId: string;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const preview = useCapability<TriggerSchedulePreviewWire>(
    http,
    'preview_trigger_schedule',
    { schedule: proposal.schedule, count: PROPOSAL_PREVIEW_COUNT },
    { enabled: can('preview_trigger_schedule') === true },
  );
  if (preview.state.status === 'loading') {
    return <span className="text-3">{t('正在算…', 'Working it out…')}</span>;
  }
  if (preview.state.status === 'error') {
    const err = preview.state.error;
    const problems =
      err instanceof HttpError &&
      err.code === 'invalid_params' &&
      Array.isArray(err.details?.problems)
        ? err.details.problems.filter((problem): problem is string => typeof problem === 'string')
        : [];
    return (
      <span className="text-warn" data-testid={`${testId}-problem`}>
        {problems.length > 0
          ? problems.map((problem) => scheduleProblemText(problem, t)).join(t('；', '; '))
          : t('算不出运行时间', 'Could not work out the run times')}
      </span>
    );
  }
  const { nextRunsAt } = preview.state.data;
  if (nextRunsAt.length === 0) {
    return (
      <span className="text-warn" data-testid={testId}>
        {t('按这个时间表，它不会再运行。', 'On this schedule it never runs again.')}
      </span>
    );
  }
  return (
    <span className="tabular" data-testid={testId}>
      {nextRunsAt.map((at) => formatInZone(at, proposal.schedule.timezone)).join(' · ')}
    </span>
  );
}

export interface TriggerProposalActionsProps {
  readonly http: CapabilityCaller;
  readonly trigger: TriggerWire;
  readonly proposal: TriggerRevisionWire;
  /** The reading its summary shows: the confirm says the same. */
  readonly procedures: SeenProcedures;
  /** The reader's own principal, when known: only the person it was made for decides it. */
  readonly viewerId: string | null;
  readonly onDone: (outcome: TriggerOperationOutcome) => void;
  /** Distinguishes two sets of these buttons on one page (the card and the page never share). */
  readonly testIdPrefix?: string;
}

type OpenDecision = 'confirm' | 'reject' | null;

/**
 * 确认 and 拒绝 for a proposal the reader may decide (`mayDecideProposal`: it is waiting, and they
 * are its person), each behind a confirm saying what it does. Both name the revision read
 * (`{ triggerId, revision }`), so a proposal that moved on in the meantime is refused (409
 * `illegal_transition`) and read again rather than decided blind. Nothing for anyone else: a
 * workspace owner cannot decide a proposal for its person (I-T1).
 */
export function TriggerProposalActions({
  http,
  trigger,
  proposal,
  procedures,
  viewerId,
  onDone,
  testIdPrefix = 'trigger-proposal',
}: TriggerProposalActionsProps) {
  const t = useT();
  const can = useRoleCan(http);
  const [open, setOpen] = useState<OpenDecision>(null);
  const errors = triggerErrors(t);
  const triggerId = trigger.id;
  const revision = proposal.revision;
  const isNew = trigger.status === 'proposed';

  const decide = useCallback(
    async (call: () => Promise<TriggerWire>, message: string) => {
      try {
        await call();
      } catch (error) {
        if (error instanceof HttpError && error.code === 'illegal_transition') {
          onDone({ kind: 'stale' });
        }
        throw error;
      }
      onDone({ kind: 'done', message });
    },
    [onDone],
  );

  if (!mayDecideProposal(trigger, proposal, viewerId)) return null;
  const canConfirm = can('confirm_trigger') !== false;
  const canReject = can('reject_trigger') !== false;
  if (!canConfirm && !canReject) return null;

  const openProps = (decision: Exclude<OpenDecision, null>) => ({
    open: open === decision,
    onOpenChange: (next: boolean) => setOpen(next ? decision : null),
    errorOverrides: errors,
    testId: `${testIdPrefix}-${decision}-confirm`,
  });
  const anchor = (decision: Exclude<OpenDecision, null>, label: string, primary: boolean) => (
    <Button
      variant={primary ? 'primary' : 'secondary'}
      size="s"
      onClick={() => setOpen(decision)}
      data-testid={`${testIdPrefix}-${decision}`}
    >
      {label}
    </Button>
  );

  return (
    <div className="row-wrap" data-testid={`${testIdPrefix}-actions`}>
      {canConfirm ? (
        <Confirm
          tier="medium"
          {...openProps('confirm')}
          anchor={anchor('confirm', t('确认', 'Confirm'), true)}
          title={
            isNew
              ? t('确认这个定时任务', 'Confirm this scheduled task')
              : t(`确认第 ${proposal.revision} 版`, `Confirm revision ${proposal.revision}`)
          }
          target={proposal.name}
          impact={[
            // GO19b: first what it does by itself — nobody confirms each run.
            ...runsImpact(procedures.of(proposal.action), proposal.action, t),
            isNew
              ? t(
                  '它马上生效：按上面的时间表以你的名义、在每次的预算内运行，结果写回平台为它建的对话',
                  'It becomes active now: it runs on the schedule above, in your name and within each run’s budget, and reports back to the conversation the platform makes for it',
                )
              : t(
                  `这一版取代正在生效的第 ${trigger.revision ?? ''} 版，从下一个时间点起按它运行；已经发起的目标不受影响`,
                  `It replaces revision ${trigger.revision ?? ''}, in force now, from its next time; a goal already started is not affected`,
                ),
            pausedRunText(proposal.action.kind, t),
            t(
              '每次运行都不能直接访问公网，只能通过门访问已连接的系统',
              'No run can reach the public internet directly; it reaches connected systems only through their gates',
            ),
            t(
              '确认前会像你自己建的一样再检查一次：你的角色、时间表、预算、只读 Worker、工作区日成本上限、你生效中的定时任务数',
              'It is checked again as if you made it yourself: your role, the schedule, the budget, the read-only Worker, the workspace’s daily cost cap and your active scheduled tasks',
            ),
            t(
              '之后可以随时暂停、修改或删除它',
              'You can pause, change or delete it at any time afterwards',
            ),
          ]}
          confirmLabel={t('确认', 'Confirm')}
          onConfirm={() =>
            decide(
              () => http.call<TriggerWire>('confirm_trigger', { triggerId, revision }),
              isNew
                ? t('定时任务已确认，开始生效', 'Scheduled task confirmed; it is active now')
                : t(
                    `第 ${proposal.revision} 版已确认，开始生效`,
                    `Revision ${proposal.revision} confirmed; it is in force now`,
                  ),
            )
          }
        />
      ) : null}
      {canReject ? (
        <Confirm
          tier="medium"
          {...openProps('reject')}
          anchor={anchor('reject', t('拒绝', 'Turn down'), false)}
          title={t('拒绝这份提议', 'Turn this proposal down')}
          target={proposal.name}
          impact={[
            isNew
              ? t(
                  '它作废：从没运行过，也不会运行；在定时任务列表的「已删除」里还能看到',
                  'It is discarded: it never ran and never will; it is still listed under Deleted',
                )
              : t(
                  `只拒绝这份改动：正在生效的第 ${trigger.revision ?? ''} 版照常运行`,
                  `Only this change is turned down: revision ${trigger.revision ?? ''}, in force now, keeps running`,
                ),
          ]}
          confirmLabel={t('拒绝', 'Turn down')}
          onConfirm={() =>
            decide(
              () => http.call<TriggerWire>('reject_trigger', { triggerId, revision }),
              isNew
                ? t(
                    '提议已拒绝，定时任务作废',
                    'Proposal turned down; the scheduled task is discarded',
                  )
                : t(
                    '改动已拒绝，正在生效的版本不变',
                    'Change turned down; the revision in force stays',
                  ),
            )
          }
        />
      ) : null}
    </div>
  );
}

/** Whether a proposal waits for the reader, for the sentence over the buttons. */
export function proposalAwaits(
  trigger: TriggerWire,
  proposal: TriggerRevisionWire,
  viewerId: string | null,
): 'viewer' | 'creator' | null {
  if (!proposalWaiting(trigger, proposal)) return null;
  return mayDecideProposal(trigger, proposal, viewerId) ? 'viewer' : 'creator';
}
