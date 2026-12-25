import { visibleText } from '@nexttime/shared';
import { useId } from 'react';
import { deliverableFields } from '../../lib/goal-deliverable.js';
import { type PlanDraft, draftOutputSchema } from '../../lib/goal-plan-draft.js';
import { useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { Field, describedBy } from '../kit/field.js';
import { Select } from '../kit/select.js';

/**
 * components/goals/DeliverableField (A3): which text the goal hands its requester — picked from
 * what the draft's steps declare they report: a required text field at the top of a step's output
 * contract. Changing it starts no step again.
 */
export function DeliverableField({
  draft,
  error,
  onChange,
}: {
  readonly draft: PlanDraft;
  readonly error: string | null;
  readonly onChange: (deliverable: PlanDraft['deliverable']) => void;
}) {
  const t = useT();
  const id = useId();
  const kept = draft.steps.filter((step) => !step.removed);
  const options = kept.flatMap((step) =>
    deliverableFields(draftOutputSchema(step)).map((field) => ({ uid: step.uid, field, step })),
  );
  const chosen = draft.deliverable;
  const at = kept.find((step) => step.uid === chosen?.uid);
  // The one the plan names, when its step no longer declares it: still shown, with what is wrong.
  if (chosen && at && !options.some((o) => o.uid === chosen.uid && o.field === chosen.field)) {
    options.push({ uid: chosen.uid, field: chosen.field, step: at });
  }
  const optionValue = (item: { readonly uid: string; readonly field: string }) =>
    JSON.stringify([item.uid, item.field]);
  const tip = infoTip('goalDeliverable', t);
  const hint =
    options.length === 0
      ? t(
          '没有可选的：要先有步骤在输出约定里声明一个必填的文本字段。',
          'Nothing to pick yet: a step has to declare a required text field in its output contract first.',
        )
      : t(
          '目标页顶部会显示这份结果。改这一项不会让步骤重做。',
          'The goal’s page shows it at the top. Changing this starts no step again.',
        );
  return (
    <Field
      id={id}
      label={t('交付物', 'Deliverable')}
      info={tip.text}
      infoTopic={tip.topic}
      hint={hint}
      error={error}
    >
      <Select
        id={id}
        aria-label={t('交付物', 'Deliverable')}
        className="select-fit"
        value={chosen && at ? optionValue(chosen) : ''}
        disabled={options.length === 0}
        aria-invalid={error !== null ? true : undefined}
        aria-describedby={describedBy(id, true, error !== null)}
        onChange={(event) => {
          const picked = options.find((item) => optionValue(item) === event.target.value);
          onChange(picked ? { uid: picked.uid, field: picked.field } : undefined);
        }}
        data-testid="goal-plan-deliverable"
      >
        <option value="">{t('不声明', 'None')}</option>
        {options.map((item) => (
          <option key={optionValue(item)} value={optionValue(item)}>
            {t(
              `步骤「${visibleText(item.step.key)}」的 ${visibleText(item.field)}`,
              `${visibleText(item.field)} of step ${visibleText(item.step.key)}`,
            )}
          </option>
        ))}
      </Select>
    </Field>
  );
}
