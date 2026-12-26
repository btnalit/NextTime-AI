import {
  type GoalDetailWire,
  type GoalRefutationResultWire,
  type GoalRefutationWire,
  visibleLines,
} from '@nexttime/shared';
import { useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { ErrorOverrides } from '../../lib/errors.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { type GoalViewer, goalOperations } from '../../lib/goal-actions.js';
import { refutationCauseText } from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { Icon } from '../kit/icon.js';
import { KeyValue } from '../kit/key-value.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RefChip } from '../kit/ref-chip.js';
import { DashboardCard } from '../kit/section.js';
import {
  type GoalOperationOutcome,
  goalOperationErrors,
  useNote,
  useOperationDone,
} from './GoalOperationsBar.js';

/**
 * components/goals/GoalRefutation (RS3; docs/goal-refutation-design-2026-12-23.md §6): what the
 * console shows and takes of a requester saying, after their goal ended achieved, that it was not
 * (`refute_goal`, `withdraw_goal_refutation`). The console calls it one thing everywhere: 「标为没
 * 达成」. The goal's recorded outcome stays on the page beside it. The dialog that makes the mark is `RefuteConfirm`.
 *
 *   - {@link RefutedMark}: the chip next to an outcome, on the goal's page and in the list;
 *   - {@link GoalRefutationSection}: the mark in force with who, when and why, its requester's 撤回,
 *     and the withdrawn ones struck through.
 */

export function RefutedMark({
  size = 'm',
  testId,
}: {
  readonly size?: 's' | 'm';
  readonly testId?: string;
}) {
  const t = useT();
  return (
    <span className={`chip chip-warn${size === 's' ? ' chip-s' : ''}`} data-testid={testId}>
      {t('事后标为没达成', 'Marked as not achieved afterwards')}
    </span>
  );
}

export interface GoalRefutationSectionProps {
  readonly goal: GoalDetailWire;
  readonly viewer: GoalViewer;
  readonly http: CapabilityCaller;
  readonly onDone: (outcome: GoalOperationOutcome) => void;
}

export function GoalRefutationSection({ goal, viewer, http, onDone }: GoalRefutationSectionProps) {
  const t = useT();
  const can = useRoleCan(http);
  const [open, setOpen] = useState(false);
  const run = useOperationDone(onDone, goal);
  const live = goal.refutation;
  // Newest first: the one last taken back is the one a reader asks about.
  const withdrawn = goal.refutations.filter((item) => item.withdrawnAt !== null).reverse();
  if (live === null && withdrawn.length === 0) return null;
  const withdraw = goalOperations(goal, viewer, t).withdrawRefutation;
  return (
    <DashboardCard
      title={
        live !== null
          ? t('事后标为没达成', 'Marked as not achieved afterwards')
          : t('撤回过的「没达成」标记', 'Withdrawn not-achieved marks')
      }
      actions={
        withdraw && can('withdraw_goal_refutation') !== false ? (
          <WithdrawConfirm
            open={open}
            onOpenChange={setOpen}
            errorOverrides={goalOperationErrors(t)}
            onWithdraw={(note) =>
              run(
                http.call<GoalRefutationResultWire>('withdraw_goal_refutation', {
                  goalRunId: goal.id,
                  refutationId: withdraw.refutationId,
                  ...note,
                }),
                () =>
                  t(
                    '已撤回「没达成」标记，目标又算作达成。撤回的记录留在这一页。',
                    'Mark withdrawn: the goal counts as achieved again. The withdrawn mark stays on this page.',
                  ),
                undefined,
                { takesFocus: true },
              )
            }
          />
        ) : undefined
      }
      data-testid="goal-refutation"
    >
      <div className="stack">
        {live !== null ? (
          <KeyValue items={liveItems(live, http, t)} testId="goal-refutation-live" />
        ) : null}
        {withdrawn.length > 0 ? (
          <details className="disclosure" data-testid="goal-refutation-withdrawn">
            <summary>
              <Icon name="chevron-right" size="s" className="icon-chevron" />
              {t(`已撤回的 ${withdrawn.length} 条`, `Withdrawn (${withdrawn.length})`)}
            </summary>
            <div className="disclosure-body">
              <ul className="stack">
                {withdrawn.map((item) => (
                  <WithdrawnRefutation key={item.id} item={item} />
                ))}
              </ul>
            </div>
          </details>
        ) : null}
      </div>
    </DashboardCard>
  );
}

function liveItems(live: GoalRefutationWire, http: CapabilityCaller, t: Translate) {
  const cause = refutationCauseText(live.cause, t);
  return [
    {
      key: 'cause',
      label: t('原因', 'Cause'),
      value: (
        <span className="stack-s">
          <span>{cause.label}</span>
          <span className="text-3 text-small" data-testid="goal-refutation-cause-hint">
            {cause.hint}
          </span>
        </span>
      ),
    },
    {
      key: 'reason',
      label: t('理由', 'Reason'),
      value: (
        <span className="stack-s">
          <span className="pre-wrap wrap-anywhere" data-testid="goal-refutation-reason">
            {visibleLines(live.reason)}
          </span>
          <RedactedNote value={live.reason} testId="goal-refutation-redacted" />
        </span>
      ),
    },
    {
      key: 'givenBy',
      label: t('谁标的', 'Marked by'),
      value: (
        <RefChip
          kind="principal"
          id={live.givenBy}
          http={http}
          size="s"
          testId="goal-refutation-by"
        />
      ),
    },
    {
      key: 'givenAt',
      label: t('时间', 'When'),
      value: (
        <>
          <time title={formatDateTime(live.givenAt)}>{formatRelative(live.givenAt, t)}</time>
          <span className="text-3"> · {formatDateTime(live.givenAt)}</span>
        </>
      ),
    },
  ];
}

function WithdrawConfirm({
  open,
  onOpenChange,
  errorOverrides,
  onWithdraw,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly errorOverrides: ErrorOverrides;
  readonly onWithdraw: (note: { note?: string }) => Promise<void>;
}) {
  const t = useT();
  const note = useNote();
  return (
    <div>
      <Confirm
        tier="medium"
        open={open}
        onOpenChange={(next) => {
          if (!next) note.clear();
          onOpenChange(next);
        }}
        testId="goal-refutation-withdraw-confirm"
        errorOverrides={errorOverrides}
        anchor={
          <Button
            variant="secondary"
            size="s"
            onClick={() => onOpenChange(true)}
            data-testid="goal-refutation-withdraw"
          >
            {t('撤回标记', 'Withdraw mark')}
          </Button>
        }
        title={t('撤回「没达成」标记', 'Withdraw the not-achieved mark')}
        impact={[
          t(
            '目标又算作达成，先例和达成率回到标之前的算法',
            'The goal counts as achieved again; as an earlier example and in attainment it is read as before the mark',
          ),
          t(
            '这条标记留在记录里，写明是你撤回的；以后还可以再标',
            'The mark stays on record as withdrawn by you; you can mark the goal again later',
          ),
        ]}
        confirmLabel={t('撤回标记', 'Withdraw mark')}
        confirmDisabled={note.tooLong}
        onConfirm={() => onWithdraw(note.params)}
      >
        {note.field}
      </Confirm>
    </div>
  );
}

/** A withdrawn mark: struck through, with when it was made and taken back — by the same person. */
function WithdrawnRefutation({ item }: { readonly item: GoalRefutationWire }) {
  const t = useT();
  return (
    <li className="stack-s" data-testid="goal-refutation-withdrawn-item">
      <del className="flex flex-col text-3">
        <span>{refutationCauseText(item.cause, t).label}</span>
        <span className="pre-wrap wrap-anywhere">{visibleLines(item.reason)}</span>
      </del>
      <RedactedNote value={item.reason} />
      <span className="text-small text-3">
        {t(
          `${formatDateTime(item.givenAt)} 标记 · ${formatDateTime(item.withdrawnAt)} 撤回`,
          `Marked ${formatDateTime(item.givenAt)} · withdrawn ${formatDateTime(item.withdrawnAt)}`,
        )}
      </span>
      {item.withdrawalNote !== null ? (
        <span className="flex flex-col text-small">
          <span className="pre-wrap wrap-anywhere">
            {t('撤回备注：', 'Note on withdrawing: ')}
            {visibleLines(item.withdrawalNote)}
          </span>
          <RedactedNote value={item.withdrawalNote} />
        </span>
      ) : null}
    </li>
  );
}
