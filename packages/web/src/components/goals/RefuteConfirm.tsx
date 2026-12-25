import {
  GOAL_REFUTATION_CAUSE_VALUES,
  type GoalRefutationCause,
  MAX_GOAL_NOTE_CHARS,
} from '@nexttime/shared';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { type ErrorOverrides, describeError } from '../../lib/errors.js';
import { refutationCauseText } from '../../lib/goals.js';
import { useT } from '../../lib/i18n.js';
import { Confirm } from '../kit/confirm.js';
import { Field, describedBy } from '../kit/field.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Textarea } from '../kit/textarea.js';

export interface RefuteConfirmProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly anchor: ReactNode;
  readonly errorOverrides: ErrorOverrides;
  readonly testId: string;
  readonly onRefute: (cause: GoalRefutationCause, reason: string) => Promise<void>;
}

/**
 * components/goals/RefuteConfirm (RS3): the requester's dialog to mark their achieved goal as not
 * achieved (`refute_goal`): the cause picked, never typed; the reason required. What was written
 * stays when the kernel refuses it — a suspected credential, or a mark made meanwhile.
 */
export function RefuteConfirm({
  onRefute,
  errorOverrides,
  onOpenChange,
  ...control
}: RefuteConfirmProps) {
  const t = useT();
  const causeName = useId();
  const reasonId = useId();
  const [cause, setCause] = useState<GoalRefutationCause | null>(null);
  const [reason, setReason] = useState('');
  // The refusal takes room from the dialog's scrolling body: on a phone the reason it is about
  // would be out of sight.
  const [reasonRefused, setReasonRefused] = useState(0);
  const reasonField = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reasonRefused > 0) reasonField.current?.scrollIntoView?.({ block: 'nearest' });
  }, [reasonRefused]);
  const trimmed = reason.trim();
  const over = trimmed.length - MAX_GOAL_NOTE_CHARS;
  const tooLong = over > 0;
  const missing = [
    cause === null ? t('选择原因', 'pick a cause') : null,
    trimmed === '' ? t('填写理由', 'write the reason') : null,
    tooLong ? t('缩短理由', 'shorten the reason') : null,
  ].filter((item): item is string => item !== null);
  return (
    <Confirm
      tier="medium"
      {...control}
      onOpenChange={(next) => {
        // It stays mounted while closed: what the requester chose to discard must not come back.
        if (!next) {
          setCause(null);
          setReason('');
        }
        onOpenChange(next);
      }}
      title={t('把这个目标标为没达成', 'Mark this goal as not achieved')}
      description={t(
        '原来的结论不会改，这条记录会让这个目标不再算作成功的先例。',
        'The recorded outcome does not change; this record stops the goal from counting as a success to learn from.',
      )}
      impact={[
        t(
          '达成率里按目标结果算的部分，会把它算作没达成；自己有验收检查的步骤仍按检查算',
          'Attainment that follows the goal’s outcome counts it as not achieved; a step with acceptance checks of its own still goes by those',
        ),
        t(
          '标了以后不能改原因和理由，只能撤回再重新标',
          'The cause and reason cannot be edited afterwards, only withdrawn and marked again',
        ),
      ]}
      confirmLabel={t('标为没达成', 'Mark as not achieved')}
      confirmDisabled={missing.length > 0}
      errorOverrides={{
        ...errorOverrides,
        illegal_transition: t(
          '这个目标刚刚已经标过没达成，原因或理由和这次填的不一样，所以这次没有保存。要换成这次的说法：先复制这里的理由，关掉这个框，撤回页面上那条，再重新标。',
          'This goal has just been marked as not achieved already, with another cause or reason, so this one was not saved. To use this one instead: copy the reason here, close this, withdraw the mark on the page, then mark it again.',
        ),
        credentials_in_text: t(
          '理由里有像凭据的写法（token、key、密码的值，或 Bearer、Authorization、名称=值 这样的写法），已拒绝，什么也没保存。把它改成描述发生了什么，比如「token 过期了」「密码不对」，再提交。',
          'The reason looks like it carries a credential (a token, key or password value, or a Bearer, Authorization or name=value form), so it was refused and nothing was saved. Describe what happened instead — "the token expired", "the password is wrong" — and submit again.',
        ),
      }}
      onConfirm={async () => {
        if (cause === null) return;
        try {
          await onRefute(cause, trimmed);
        } catch (error) {
          if (describeError(error).code === 'credentials_in_text') setReasonRefused((n) => n + 1);
          throw error;
        }
      }}
    >
      <fieldset className="stack-s" data-testid="goal-refute-cause">
        <legend className="field-label">
          {t('原因', 'Cause')}
          <span className="field-required" aria-hidden>
            *
          </span>
        </legend>
        {GOAL_REFUTATION_CAUSE_VALUES.map((value) => {
          const text = refutationCauseText(value, t);
          return (
            <label key={value} className="radio-option">
              <input
                type="radio"
                name={causeName}
                required
                value={value}
                checked={cause === value}
                onChange={() => setCause(value)}
              />
              <span className="flex flex-col">
                <span>{text.label}</span>
                <span className="text-small text-3">{text.hint}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
      <div ref={reasonField}>
        <Field
          id={reasonId}
          label={t('理由', 'Reason')}
          required
          hint={t(
            `哪里没达成、怎么发现的，最多 ${MAX_GOAL_NOTE_CHARS} 字。不要写凭据的值。`,
            `What was not achieved and how you found out, at most ${MAX_GOAL_NOTE_CHARS} characters. Never a credential’s value.`,
          )}
          error={tooLong ? t(`超出 ${over} 字`, `${over} characters too long`) : undefined}
        >
          <Textarea
            id={reasonId}
            aria-label={t('理由', 'Reason')}
            aria-required
            aria-describedby={describedBy(reasonId, true, tooLong)}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            minRows={3}
            maxRows={6}
            invalid={tooLong}
            data-testid="goal-refute-reason"
          />
        </Field>
      </div>
      <StillNeeded items={missing} testId="goal-refute-missing" />
    </Confirm>
  );
}
