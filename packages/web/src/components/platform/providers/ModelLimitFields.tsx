import type { EffectiveModelLimits } from '@nexttime/shared';
import { useT } from '../../../lib/i18n.js';
import {
  MODEL_LIMIT_FIELDS,
  type ModelLimitField,
  type ModelLimitsDraft,
  type ModelLimitsReading,
  contextWindowUnknown,
  emptyLimit,
  modelLimitsInvalid,
  modelLimitsText,
  overReported,
  overReportedText,
  shortContextText,
  tokensText,
} from '../../../lib/provider-limits.js';
import { Icon } from '../../kit/icon.js';

const FIELD_LABEL: Readonly<Record<ModelLimitField, { zh: string; en: string }>> = {
  contextWindow: { zh: '上下文长度', en: 'Context length' },
  outputLimit: { zh: '单次最多输出', en: 'Most per answer' },
};

export interface ModelLimitFieldsProps {
  /** 1-based, as the row's other controls name it. */
  readonly index: number;
  readonly draft: ModelLimitsDraft;
  readonly reading: ModelLimitsReading;
  /** What applies with the form as it is. */
  readonly limits: EffectiveModelLimits;
  readonly disabled: boolean;
  readonly onChange: (draft: ModelLimitsDraft) => void;
}

/**
 * How long a context a model takes and how much it answers at once, in the provider form (legacy
 * 1193). Folded under the model row like its price; the summary line says what applies and where it
 * came from, so a model nobody said it for is visible without opening it. What the two mean is said
 * once, above the model rows (`provider-model-limits-hint`).
 */
export function ModelLimitFields({
  index,
  draft,
  reading,
  limits,
  disabled,
  onChange,
}: ModelLimitFieldsProps) {
  const t = useT();
  const invalid = modelLimitsInvalid(reading);
  const unknown = contextWindowUnknown(limits);
  const assumed = tokensText(limits.contextWindow.tokens);
  const over = MODEL_LIMIT_FIELDS.some((field) => overReported(field, limits));
  const short = invalid ? null : shortContextText(limits, t);
  return (
    <details className="disclosure provider-model-price" data-testid="provider-model-limits">
      <summary>
        <Icon name="chevron-right" size="s" className="icon-chevron" />
        <span className="provider-model-limits-summary">
          <span
            data-testid="provider-model-limits-summary"
            data-state={invalid ? 'invalid' : unknown || over ? 'attention' : 'known'}
          >
            {invalid
              ? t('上下文没有填对', 'Context not filled in correctly')
              : unknown
                ? t(
                    `上下文长度未知，先按 ${assumed} 算；展开填写`,
                    `Context length unknown, taken as ${assumed}; open to enter it`,
                  )
                : modelLimitsText(limits, t)}
          </span>
          {short === null ? null : (
            <span className="field-hint" data-testid="provider-model-short-context">
              {short}
            </span>
          )}
        </span>
      </summary>
      <div className="disclosure-body">
        <div className="provider-model-limits-fields">
          {MODEL_LIMIT_FIELDS.map((field) => {
            const id = `provider-model-${index}-${field}`;
            const entry = reading[field];
            const empty = emptyLimit(field, limits, t);
            const more = entry.kind === 'set' && overReported(field, limits);
            return (
              <div className="field" key={field}>
                <label className="field-label" htmlFor={id}>
                  {t(FIELD_LABEL[field].zh, FIELD_LABEL[field].en)}
                </label>
                <input
                  id={id}
                  className="input"
                  value={draft[field]}
                  placeholder={empty.tokens}
                  onChange={(event) => onChange({ ...draft, [field]: event.target.value })}
                  disabled={disabled}
                  autoComplete="off"
                  aria-invalid={entry.kind === 'invalid' || undefined}
                  aria-label={t(
                    `模型 ${index} 的${FIELD_LABEL[field].zh}`,
                    `Model ${index} ${FIELD_LABEL[field].en.toLowerCase()}`,
                  )}
                  aria-describedby={`${id}-note`}
                  data-testid={`provider-model-${field}`}
                />
                <p
                  className={entry.kind === 'invalid' ? 'field-error' : 'field-hint'}
                  data-state={more ? 'attention' : undefined}
                  id={`${id}-note`}
                  data-testid={`provider-model-${field}-note`}
                >
                  {entry.kind === 'invalid'
                    ? entry.problem
                    : more
                      ? overReportedText(field, limits, t)
                      : empty.hint}
                </p>
              </div>
            );
          })}
        </div>
      </div>
    </details>
  );
}
