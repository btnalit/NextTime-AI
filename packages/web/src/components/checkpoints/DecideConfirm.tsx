import {
  MAX_GOAL_NOTE_CHARS,
  type StepApprovalDecision,
  type StepApprovalFollowingWire,
} from '@nexttime/shared';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { describeError } from '../../lib/errors.js';
import { useT } from '../../lib/i18n.js';
import { agreeingLines, promptGoesOn, promptLine } from '../../lib/step-approvals.js';
import { Confirm, type ImpactLine } from '../kit/confirm.js';
import { Field, describedBy } from '../kit/field.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Textarea } from '../kit/textarea.js';

export interface DecideConfirmProps {
  readonly decision: StepApprovalDecision;
  /** The question: the open dialog covers it on the card. */
  readonly prompt: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly anchor: ReactNode;
  readonly reason: string;
  readonly onReason: (reason: string) => void;
  /** Whether the goal is paused now; `null` where that is not known (审批中心). */
  readonly paused: boolean | null;
  /** GO19b: the actions that wait for the answer, as the card shows them. */
  readonly following: StepApprovalFollowingWire | null;
  readonly onConfirm: () => Promise<void>;
}

/**
 * components/checkpoints/DecideConfirm (GO19a-2): the last look before a checkpoint is answered —
 * the question, what the answer does, and why (required with a no: it is all the requester gets to
 * go on). An answer cannot be taken back, so both have one. The reason is the card's to keep: a card that
 * changed meanwhile closes this dialog and must not drop what was written.
 */
export function DecideConfirm({
  decision,
  prompt,
  anchor,
  reason,
  onReason,
  paused,
  following,
  onConfirm,
  ...control
}: DecideConfirmProps) {
  const t = useT();
  const id = useId();
  const agrees = decision === 'approve';
  const written = reason.trim();
  const over = written.length - MAX_GOAL_NOTE_CHARS;
  const tooLong = over > 0;
  const missing = [
    !agrees && written === '' ? t('填写理由', 'write the reason') : null,
    tooLong ? t('缩短理由', 'shorten the reason') : null,
  ].filter((item): item is string => item !== null);
  // The refusal takes room from the dialog's scrolling body: on a phone the reason it is about
  // would be out of sight.
  const [refused, setRefused] = useState(0);
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (refused > 0) field.current?.scrollIntoView?.({ block: 'nearest' });
  }, [refused]);
  const resumeLine =
    paused === false
      ? null
      : paused
        ? t(
            '目标现在是暂停的：同意之后它不会自己往下走，还要点「继续」',
            'The goal is paused: agreeing does not set it going again; it still has to be resumed',
          )
        : t(
            '目标如果正暂停着，要等请求人让它继续，才会往下走',
            'If the goal is paused, it goes on only once its requester resumes it',
          );
  const impact: readonly ImpactLine[] = agrees
    ? [
        t(
          '排在这个检查点后面的步骤可以开始了；这个回答不能撤回',
          'The steps after this checkpoint may start; this answer cannot be taken back',
        ),
        ...agreeingLines(following, t).map(({ text, tone }) => (tone ? { text, tone } : text)),
        ...(resumeLine === null ? [] : [resumeLine]),
      ]
    : [
        t(
          '计划停在这里，目标暂停，等请求人决定下一步：再问一次、改计划，或结束目标',
          'The plan stops here and the goal pauses for its requester: ask again, change the plan or end the goal',
        ),
        t(
          '理由会给请求人看，也记入审计；这个回答不能撤回',
          'The requester sees your reason and it is kept in the audit trail; this answer cannot be taken back',
        ),
      ];
  return (
    <Confirm
      tier="medium"
      align="start"
      {...control}
      anchor={anchor}
      title={
        agrees ? t('同意继续', 'Agree to go on') : t('不同意，停在这里', 'Disagree and stop here')
      }
      description={
        <span className="wrap-anywhere" data-testid="checkpoint-confirm-prompt">
          {promptLine(prompt)}
          {promptGoesOn(prompt) ? (
            <span className="text-3">
              {t('（后面还有，全文在卡片上）', ' (there is more: the card has all of it)')}
            </span>
          ) : null}
        </span>
      }
      impact={impact}
      confirmLabel={
        agrees ? t('同意继续', 'Agree, go on') : t('不同意，停在这里', 'Disagree, stop here')
      }
      confirmDisabled={missing.length > 0}
      errorOverrides={{
        not_found: t(
          '你现在不能决定这个检查点了：可能你在这个门上的授权刚被收回。你的回答没有保存。',
          'You can no longer decide this checkpoint: your access to its gate may just have been withdrawn. Your answer was not saved.',
        ),
        credentials_in_text: t(
          '理由里有像凭据的写法（token、key、密码的值，或 Bearer、Authorization、名称=值 这样的写法），已拒绝，什么也没保存。把它改成描述发生了什么，再提交。',
          'The reason looks like it carries a credential (a token, key or password value, or a Bearer, Authorization or name=value form), so it was refused and nothing was saved. Describe what happened instead, and submit again.',
        ),
      }}
      onConfirm={async () => {
        try {
          await onConfirm();
        } catch (error) {
          if (describeError(error).code === 'credentials_in_text') setRefused((n) => n + 1);
          throw error;
        }
      }}
      testId={`checkpoint-${decision}-confirm`}
    >
      <div ref={field}>
        <Field
          id={id}
          label={agrees ? t('理由（可选）', 'Reason (optional)') : t('理由', 'Reason')}
          required={!agrees}
          hint={
            agrees
              ? t(
                  `和你的回答一起记下，最多 ${MAX_GOAL_NOTE_CHARS} 字。不要写凭据的值。`,
                  `Kept with your answer, at most ${MAX_GOAL_NOTE_CHARS} characters. Never a credential’s value.`,
                )
              : t(
                  `哪里不行、要改成什么样，请求人照着它决定下一步。最多 ${MAX_GOAL_NOTE_CHARS} 字，不要写凭据的值。`,
                  `What is wrong and what should change: the requester goes by it. At most ${MAX_GOAL_NOTE_CHARS} characters, never a credential’s value.`,
                )
          }
          error={tooLong ? t(`超出 ${over} 字`, `${over} characters too long`) : undefined}
        >
          <Textarea
            id={id}
            aria-label={t('理由', 'Reason')}
            aria-required={!agrees}
            aria-describedby={describedBy(id, true, tooLong)}
            value={reason}
            onChange={(event) => onReason(event.target.value)}
            minRows={agrees ? 2 : 3}
            maxRows={6}
            invalid={tooLong}
            data-testid="checkpoint-reason"
          />
        </Field>
      </div>
      <StillNeeded items={missing} testId="checkpoint-missing" />
    </Confirm>
  );
}
