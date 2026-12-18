import type { LlmProviderModelCostWire } from '@nexttime/shared';
import { useT } from '../../../lib/i18n.js';
import {
  MODEL_PRICE_RATES,
  type ModelPriceDraft,
  type ModelPriceRate,
  type ModelPriceReading,
  modelPriceText,
} from '../../../lib/provider-form.js';
import { Icon } from '../../kit/icon.js';

const RATE_LABEL: Readonly<Record<ModelPriceRate, { zh: string; en: string }>> = {
  input: { zh: '输入', en: 'Input' },
  output: { zh: '输出', en: 'Output' },
  cacheRead: { zh: '缓存读取', en: 'Cache read' },
  cacheWrite: { zh: '缓存写入', en: 'Cache write' },
};

export interface ModelPriceFieldsProps {
  /** 1-based, as the row's other controls name it. */
  readonly index: number;
  readonly draft: ModelPriceDraft;
  readonly reading: ModelPriceReading;
  /** The volume tiers of the stored price: kept on save, not edited here. */
  readonly tiers: LlmProviderModelCostWire['tiers'];
  readonly disabled: boolean;
  readonly onChange: (draft: ModelPriceDraft) => void;
}

/**
 * A model's price in the provider form (legacy 1104): four rates in US dollars per million tokens,
 * the same four llm-proxy prices each call with. Folded under the model row; the summary line
 * says whether the model has a price, so an unpriced model is visible without opening it.
 */
export function ModelPriceFields({
  index,
  draft,
  reading,
  tiers,
  disabled,
  onChange,
}: ModelPriceFieldsProps) {
  const t = useT();
  const marked = new Set(reading.kind === 'invalid' ? reading.rates : []);
  const errorId = `provider-model-${index}-price-error`;
  return (
    <details className="disclosure provider-model-price" data-testid="provider-model-price">
      <summary>
        <Icon name="chevron-right" size="s" className="icon-chevron" />
        <span data-testid="provider-model-price-summary" data-state={reading.kind}>
          {reading.kind === 'priced'
            ? `${t('价格：', 'Price: ')}${modelPriceText(reading.rates, t)}`
            : reading.kind === 'invalid'
              ? t('价格还没填完', 'Price not finished')
              : t('价格：未设，调用记不了花费', 'Price: none, calls are recorded with no cost')}
        </span>
      </summary>
      <div className="disclosure-body">
        <div className="provider-model-price-rates">
          {MODEL_PRICE_RATES.map((rate) => {
            const id = `provider-model-${index}-price-${rate}`;
            return (
              <div className="field" key={rate}>
                <label className="field-label" htmlFor={id}>
                  {t(RATE_LABEL[rate].zh, RATE_LABEL[rate].en)}
                </label>
                <input
                  id={id}
                  className="input"
                  value={draft[rate]}
                  onChange={(event) => onChange({ ...draft, [rate]: event.target.value })}
                  disabled={disabled}
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="0"
                  aria-invalid={marked.has(rate) || undefined}
                  aria-label={t(
                    `模型 ${index} 的${RATE_LABEL[rate].zh}价格`,
                    `Model ${index} ${RATE_LABEL[rate].en.toLowerCase()} price`,
                  )}
                  aria-describedby={marked.has(rate) ? errorId : undefined}
                  data-testid={`provider-model-price-${rate}`}
                />
              </div>
            );
          })}
        </div>
        {reading.kind === 'invalid' ? (
          <p className="field-error" id={errorId} data-testid="provider-model-price-error">
            {reading.problem}
          </p>
        ) : null}
        <p className="field-hint">
          {t(
            '单位是美元 / 每百万 token，按供应商价目表填。「输入」不含读缓存和写缓存的 token，它们按缓存两项计；四项都清空就是不设价格。新价格只算保存之后的调用。',
            'US dollars per million tokens, from the provider’s price list. Input excludes the tokens read from or written to the cache, which the two cache rates price; clear all four for no price. A new price counts calls made after saving.',
          )}
        </p>
        {tiers !== undefined && tiers.length > 0 ? (
          <p className="field-hint" data-testid="provider-model-price-tiers">
            {t(
              `这个价格还带 ${tiers.length} 档按输入量加价的阶梯（来自配置文件），保存时原样保留；控制台不改阶梯，清空价格会连阶梯一起去掉。`,
              `This price also has ${tiers.length} volume tier(s) from the providers file; saving keeps them as they are. The console does not edit tiers; clearing the price drops them too.`,
            )}
          </p>
        ) : null}
      </div>
    </details>
  );
}
